// The first stage's claim scene: the real Agent builds a hanok from its first stage's bill (the foundation, the floor, the wall
// beside the door and the door) and one oak sign, nothing more; a scripted model asks for the build skill, as `small-home.ts`
// does. The step must end after stage 1 ("stages 1-1"); C0 the build step itself placed the sign (no claim visit after it
// did); A every cell of stage 1 holds its block; B the door stands; C the sign stands at the plan's spot. The bot then walks
// away from the door, so the sign watch has a move to scan after, and D the
// claim another bot reads (the query of `signs.ts` for a reader that is not the owner) is an area claim, not pending, whose box
// holds every floor cell of the plan. Each witness says what it read; the run also reports each phase's server ticks (world age).
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import { FACINGS, type WorldCell } from "#brain/building/blueprint.ts";
import { stageCells } from "#brain/building/stage-progress.ts";
import { planTemplate, type HousePlan } from "#brain/building/plan.ts";
import { templateFor } from "#brain/building/templates.ts";
import type { BlockCell } from "#brain/runtime-client.ts";
import { signClaimOfRow, signClaimsQuery, type SignClaimFact } from "#brain/runtime-signs.ts";
import type { ScenarioContext } from "../scenario.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript, skillSteps, waitFor } from "../bedtime/scripted-scene.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { cellText, homeParams, phaseSpans, sameCell, startListening, walkAway, type Bot, type Cell, type Scene } from "./home-scene.ts";

/** Bounds in server ticks, each a stall backstop of `waitServerTicks` or `waitFor`. */
/** The build step's end: 700 ticks, the measured worst of the 6 runs at 20 tps (680-700, this scene), times 4 as `small-home.ts` does. */
const BUILD_TICKS = 2800;
const CLAIM_TICKS = 400;
const CLAIM_POLL_TICKS = 20;
/** The step's own words for the model. */
const STEP_TEXT = "build your hanok here";
/** The stage the step must stop after: stage 1 of the plan (its blocks are carried, the next stage's are not). */
const FIRST_STAGE_END = "stages 1-1 of ";
/** The reader of the claim: not the owner, as the other bots read it (`signClaimsQuery` leaves the owner's own claims out). */
const READER = "Neighbour";

/** The most cells one `view_blocks` call takes (its schema: at most 32 `cells`; `template-build.ts` reads the same way). */
const CELLS_PER_READ = 32;

/** The blocks at `cells`, in the same order, read in calls of at most CELLS_PER_READ cells. */
async function readCells(scene: Scene, cells: readonly Cell[]): Promise<BlockCell[]> {
  const read: BlockCell[] = [];
  for (let start = 0; start < cells.length; start += CELLS_PER_READ) {
    read.push(...(await scene.runtime.cellsAt(cells.slice(start, start + CELLS_PER_READ))));
  }
  return read;
}

/** What the scene works on: the house's door, its plan, the cells of its first stage and the build step both calls send. */
interface Home {
  readonly door: Cell;
  readonly plan: HousePlan;
  readonly firstStage: readonly WorldCell[];
  readonly step: object;
}

/** The plan of `templateId` at the door, its first stage's cells, and the build step the scripted model asks for. */
function homeOf(templateId: string, door: Cell, facing: (typeof FACINGS)[number]): Home {
  const template = templateFor(templateId);
  assert.ok(template !== undefined, `no house template "${templateId}"`);
  const plan = planTemplate(template, { door, facing });
  assert.ok(plan.sign !== null, `the template ${templateId} has a sign spot`);
  const firstStage = stageCells(plan, plan.stages[0]!);
  assert.ok(plan.cells.some((cell) => cell.role === "floor"), `the template ${templateId} has floor cells to claim`);
  return { door, plan, firstStage, step: { skill: "build", template: templateId, own: true, x: door.x, y: door.y, z: door.z, facing } };
}

/** Asks the scripted model for the build step once, then the order that makes the real Agent send it. */
function askBuild(scene: Scene, step: object, text: string): void {
  scene.action.reply({ step }, { done: "house step ended" });
  scene.agent["take"]({ text, requester: "Player", purpose: null });
}

/** Witness C0: the build step placed the sign itself. The claim visit that runs after a step logs "claim visit: placed" (or "filled") when it writes a sign, so no such line means the step's own claim did it. */
function assertBuiltSign(scene: Scene): string {
  const visit = scene.logs.find((line) => /^claim visit: (placed|filled)/u.test(line));
  assert.equal(visit, undefined, `witness C0: the claim visit after the build step placed the sign, not the build step: ${visit}`);
  return "C0 the build step placed the sign (no claim visit wrote one)";
}

/** Witness A: every cell of stage 1 holds its planned block, the door's cell included (B reads that cell alone). */
async function assertFirstStage(scene: Scene, home: Home): Promise<string> {
  const cells = await readCells(scene, home.firstStage);
  const counts = new Map<string, number>();
  home.firstStage.forEach((cell, index) => {
    const read = cells[index];
    assert.ok(read?.loaded, `witness A: the ${cell.role} cell ${cellText(cell)} is loaded`);
    assert.equal(read.name, cell.block, `witness A: the ${cell.role} cell ${cellText(cell)} holds ${cell.block}, not ${read.name}`);
    counts.set(cell.role, (counts.get(cell.role) ?? 0) + 1);
  });
  return `A ${home.firstStage.length} cells of stage 1 hold their blocks (${[...counts].map(([role, count]) => `${role} ${count}`).join(", ")})`;
}

/** Witness B: the door's lower cell reads oak_door (the template's door, placed with the first stage). */
async function assertDoor(scene: Scene, home: Home): Promise<string> {
  const [cell] = await scene.runtime.cellsAt([home.door]);
  assert.equal(cell?.name, "oak_door", `witness B: the door cell ${cellText(home.door)} holds oak_door, not ${cell?.name}`);
  return `B oak_door at ${cellText(home.door)}`;
}

/** Witness C: the sign's cell reads a sign (the claim sign the bot carried, placed after stage 1). */
async function assertSign(scene: Scene, home: Home): Promise<string> {
  const [cell] = await scene.runtime.cellsAt([home.plan.sign!.position]);
  assert.match(cell?.name ?? "", /_sign$/, `witness C: the sign cell ${cellText(home.plan.sign!.position)} holds a sign, not ${cell?.name}`);
  return `C ${cell?.name} at ${cellText(home.plan.sign!.position)}`;
}

/** The claim of the sign at `sign` as a reader that is not its owner computes it: the same query and row reader as the brain's. */
async function readClaim(scene: Scene, bot: Bot, sign: Cell): Promise<SignClaimFact | undefined> {
  const rows = await scene.runtime.queryBotData(signClaimsQuery(READER, { position: sign, dimension: bot.game.dimension }));
  return rows.map(signClaimOfRow).find((claim) => sameCell(claim.sign, sign));
}

/** What is wrong with the claim: null when it is an area, not pending, and its box holds every floor cell of the plan. */
function claimProblem(claim: SignClaimFact | undefined, home: Home): string | null {
  if (claim === undefined) return `no claim of the sign at ${cellText(home.plan.sign!.position)} yet`;
  const floors = home.plan.cells.filter((cell) => cell.role === "floor");
  const outside = floors.filter((cell) => cell.x < claim.min.x || cell.x > claim.max.x || cell.y < claim.min.y || cell.y > claim.max.y || cell.z < claim.min.z || cell.z > claim.max.z);
  const wrong = [
    claim.kind === "area" ? null : `kind ${claim.kind}, wants area`,
    claim.pending ? "pending" : null,
    outside.length === 0 ? null : `${outside.length} floor cells outside the box, the first ${cellText(outside[0]!)}`,
  ].filter((problem) => problem !== null);
  return wrong.length === 0 ? null : `the claim of the sign is wrong: ${wrong.join("; ")}`;
}

/** Witness D: the claim, polled every CLAIM_POLL_TICKS server ticks for at most CLAIM_TICKS; it reads as the area box. */
async function assertClaim(scene: Scene, bot: Bot, home: Home, signal: AbortSignal): Promise<string> {
  const startedAge = bot.time.age;
  for (;;) {
    const claim = await readClaim(scene, bot, home.plan.sign!.position);
    const problem = claimProblem(claim, home);
    if (problem === null) {
      const floors = home.plan.cells.filter((cell) => cell.role === "floor").length;
      return `D claim by ${claim!.owner}: ${claim!.kind}, box ${cellText(claim!.min)} .. ${cellText(claim!.max)}, holds all ${floors} floor cells of the plan`;
    }
    const waited = bot.time.age - startedAge;
    if (waited >= CLAIM_TICKS) throw new Error(`witness D: ${problem} after ${waited} server ticks`);
    const outcome = await waitServerTicks(bot, CLAIM_POLL_TICKS, { signal });
    if (outcome === "stalled") throw new Error(`witness D: ${problem}; the server clock stalled`);
  }
}

/** The whole scene: the first stage's bill and sign, the build step, its witnesses, the walk and the claim; each pushes to `found`. */
async function runHouse(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  const { spans, span } = phaseSpans(bot);
  await startListening(scene, bot, signal);
  span("listen");
  askBuild(scene, home.step, STEP_TEXT);
  await waitFor(bot, "the build step ends", BUILD_TICKS, () => skillSteps(scene.events, "build").length >= 1, signal);
  const step = skillSteps(scene.events, "build")[0]!;
  assert.equal(step.outcome, "done", `the build step is done: ${step.detail}`);
  assert.ok(step.detail.startsWith(FIRST_STAGE_END), `the build step ends after stage 1: ${step.detail}`);
  span("build");
  found.push(`step done: ${step.detail.slice(0, 60)}`);
  found.push(assertBuiltSign(scene));
  found.push(await assertFirstStage(scene, home));
  found.push(await assertDoor(scene, home));
  found.push(await assertSign(scene, home));
  await walkAway(scene, home.door, signal);
  span("walk");
  found.push(await assertClaim(scene, bot, home, signal));
  span("claim");
  found.push(`server ticks: ${spans.join(", ")}`);
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = homeParams(context.arena).parse(context.scenario.params);
  // The bot's data is in temporary storage: each run starts with no region, plot, sign or claim of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  try {
    await runHouse(scene, bot, homeOf(params.template, params.door, params.facing), found, signal);
    const detail = `${found.join("; ")}; extra replies ${spent.extra()}`;
    context.log?.(detail);
    return { status: "succeeded", detail };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; read before it: ${found.join("; ") || "nothing"}; extra replies=${spent.extra()}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    await scene.close();
  }
}
