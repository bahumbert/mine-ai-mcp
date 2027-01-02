// Observe a hurt actor hide in a pit with 8 cobblestone under a skeleton's bow: the walls toward the shooter go up before the dig (cover),
// an open side of the pit is closed (open-side), water beside the pit keeps the bot out of it (water), or the arrows of a live
// skeleton are counted (arrows). Each check reads the server's own answers: block updates in order, and `execute if block` queries.
import assert from "node:assert/strict";
import { z } from "zod";
import { arenaCell, arenaPoint } from "../arena/params.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioContext } from "../scenario.ts";
import { armHidePolicy, findHideResult, outcomeOf } from "./hide-scene-shared.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

export { findHideResult };

type Cell = { readonly x: number; readonly y: number; readonly z: number };
type Body = ScenarioContext["bot"];

/** The checks the four scenes name: `cover`, `open-side` and `water` pass or fail on the hide; `arrows` reports what a live shooter did. */
export const CHECKS = ["cover", "open-side", "water", "arrows"] as const;
export type HideShaftCheck = (typeof CHECKS)[number];

/** A block change the server sent for a watched cell, in the order the bot received it. */
export type CellChange = { readonly cell: string; readonly air: boolean };

/** A block position as the `execute if block` / `unless block` argument text, and as the change log's key. */
const cellKey = (cell: Cell) => `${cell.x} ${cell.y} ${cell.z}`;

/**
 * The cover pass rule: both cells of the east side are solid in the server's block updates before the cell under the actor
 * turns to air. The dig is the last thing that happens; a cover that never placed fails on the dig.
 */
export function coverOrderProblem(changes: readonly CellChange[], lid: string, east: readonly string[]): string | undefined {
  const lidAir = changes.findIndex(change => change.cell === lid && change.air);
  if (lidAir < 0) return `the cell under the actor never turned to air (${lid})`;
  for (const cell of east) {
    const solid = changes.findIndex(change => change.cell === cell && !change.air);
    if (solid < 0 || solid > lidAir) return `the dig came first: ${cell} was not solid before ${lid} turned to air`;
  }
  return undefined;
}

/** The tagged skeleton with a bow, confirmed by the server: a NoAI one is a ranged shooter the hide answers, an AI one shoots. */
async function summonShooter(context: ScenarioContext, shooter: readonly number[], tag: string, shoots: boolean): Promise<void> {
  const noAi = shoots ? "0b" : "1b";
  assert.ok(await acknowledgedCommand(context, [`summon minecraft:skeleton ${shooter.join(" ")} {NoAI:${noAi},PersistenceRequired:1b,HandItems:[{id:"minecraft:bow",count:1},{}],Tags:["${tag}"]}`],
    `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "shooter not confirmed");
}

/** Server-confirmed shell: the lid and the eight side cells are not air. Returns false for the first cell that is air. */
async function shellClosed(context: ScenarioContext, lid: Cell, sides: readonly Cell[]): Promise<boolean> {
  for (const cell of [lid, ...sides]) {
    if (!(await acknowledgedCommand(context, [], `unless block ${cellKey(cell)} air`))) return false;
  }
  return true;
}

function parseParams(context: ScenarioContext) {
  return z.object({
    check: z.enum(CHECKS),
    health: z.number().int().positive(),
    shooter: arenaPoint(context.arena),
    lid: arenaCell(context.arena),
    feet: arenaCell(context.arena),
    head: arenaCell(context.arena),
    sides: z.array(arenaCell(context.arena)).length(8),
    observeTicks: z.number().int().positive(),
  }).parse(context.scenario.params);
}
type Params = ReturnType<typeof parseParams>;

/** What the body did while the run watched it, until `dispose`. */
type Watch = {
  readonly changes: CellChange[];
  readonly state: { died: boolean; hits: number; arrows: number; inWater: boolean };
  dispose(): void;
};

/** Watch the body: block updates of the watched cells, death, health drops, arrows spawned, water at the feet or head on any tick. */
function watchBody(bot: Body, watched: readonly Cell[]): Watch {
  const changes: CellChange[] = [];
  const keys = new Set(watched.map(cellKey));
  const state = { died: false, hits: 0, arrows: 0, inWater: false };
  let lastHealth = bot.health;
  const onBlockUpdate = (_before: unknown, after: { readonly name: string; readonly position: Cell } | null) => {
    if (after && keys.has(cellKey(after.position))) changes.push({ cell: cellKey(after.position), air: after.name === "air" });
  };
  const onDeath = () => { state.died = true; };
  const onHealth = () => { if (bot.health < lastHealth) state.hits += 1; lastHealth = bot.health; };
  const onSpawn = (entity: { readonly name?: string | null }) => { if (entity.name === "arrow") state.arrows += 1; };
  // The body's feet and head cells: water in either is the body in water.
  const onTick = () => {
    const feet = bot.entity.position.floored();
    if ([feet, feet.offset(0, 1, 0)].some(cell => bot.blockAt(cell)?.name === "water")) state.inWater = true;
  };
  bot.on("blockUpdate", onBlockUpdate);
  bot.on("death", onDeath);
  bot.on("health", onHealth);
  bot.on("entitySpawn", onSpawn);
  bot.on("physicsTick", onTick);
  return {
    changes,
    state,
    dispose() {
      bot.off("blockUpdate", onBlockUpdate);
      bot.off("death", onDeath);
      bot.off("health", onHealth);
      bot.off("entitySpawn", onSpawn);
      bot.off("physicsTick", onTick);
    },
  };
}

const receiptsOf = (events: readonly SurvivalReceipt[]) => events.map(event => [event.source, event.kind]);
const responseOf = (receipt: SurvivalReceipt | undefined) => (receipt ? (receipt.evidence as { response?: unknown }).response : null);

/**
 * The arrows check: a live shooter shot, or the shell closed before its first arrow (without the hide's walls first, this skeleton
 * shot in 10 of 10 runs and killed in 8, 2027-01-01); the shell is closed only on a hide that held or recovered and capped.
 */
async function checkArrows(context: ScenarioContext, p: Params, watch: Watch, events: SurvivalReceipt[]): Promise<string> {
  const { died, hits, arrows } = watch.state;
  const hidden = outcomeOf(events);
  const response = responseOf(hidden);
  assert.ok(died || hidden, `hide outcome missing within ${p.observeTicks} ticks; receipts=${JSON.stringify(receiptsOf(events))}`);
  let closed: boolean | null = null;
  if (!died) {
    const hide = findHideResult(hidden?.evidence);
    const held = hide !== undefined && response === "hide" && hide.capped === true && (hide.kind === "held" || hide.kind === "recovered");
    closed = held && await shellClosed(context, p.lid, p.sides);
  }
  assert.ok(arrows > 0 || died || closed === true, "the skeleton never shot, and the shell is not closed");
  return JSON.stringify({ check: p.check, died, hits, arrows, closed, response });
}

/** The water check: the body never entered the water, the reflex did not hide beside it, and the health stands. */
function checkWater(bot: Body, p: Params, watch: Watch, events: SurvivalReceipt[]): string {
  assert.ok(!watch.state.died, "actor died during the hide");
  assert.ok(!watch.state.inWater, "the bot was in water");
  const hidden = outcomeOf(events);
  assert.ok(hidden, `hostile claim did not settle within ${p.observeTicks} ticks; receipts=${JSON.stringify(receiptsOf(events))}`);
  const response = responseOf(hidden);
  assert.notEqual(response, "hide", "a hide outcome ended beside the water");
  assert.equal(bot.health, p.health, `actor health ${bot.health}, not ${p.health}`);
  return JSON.stringify({ check: p.check, response, hits: watch.state.hits, receipts: receiptsOf(events) });
}

/** The cover and open-side checks: a hide that capped and held, with the cover's order and the shell closed. */
async function checkHide(context: ScenarioContext, p: Params, watch: Watch, events: SurvivalReceipt[]): Promise<string> {
  const bot = context.bot;
  assert.ok(!watch.state.died, "actor died during the hide");
  const hidden = outcomeOf(events);
  assert.ok(hidden, `hide outcome missing within ${p.observeTicks} ticks; receipts=${JSON.stringify(receiptsOf(events))}`);
  const response = responseOf(hidden);
  assert.equal(response, "hide", `the reflex answered with ${String(response)}, not hide`);
  const hide = findHideResult(hidden.evidence);
  assert.ok(hide, `hide result missing from the outcome: ${JSON.stringify(hidden.evidence)}`);
  assert.equal(hide.capped, true, `shelter not capped: ${JSON.stringify(hide)}`);
  assert.ok(hide.kind === "held" || hide.kind === "recovered", `hide ended ${String(hide.kind)}, not held or recovered: ${JSON.stringify(hide)}`);
  if (p.check === "cover") {
    const problem = coverOrderProblem(watch.changes, cellKey(p.lid), [cellKey(p.feet), cellKey(p.head)]);
    if (problem) throw new Error(problem);
  }
  assert.ok(await shellClosed(context, p.lid, p.sides), `shell not closed: hide ${JSON.stringify(hide)}`);
  assert.equal(bot.health, p.health, `actor health ${bot.health}, not ${p.health}`);
  return JSON.stringify({ check: p.check, hide, changes: watch.changes, hits: watch.state.hits, receipts: receiptsOf(events) });
}

/** Arm the receipt observer and the body watch, run the check, then clear the observers and the shooter in finally. */
export async function run(context: ScenarioContext) {
  const p = parseParams(context);
  const { bot } = context;
  const tag = `hsh_${bot.username}`;
  const events: SurvivalReceipt[] = [];
  assert.ok(context.onSurvivalReceipt, "survival receipt observer missing");
  const stopReceipts = context.onSurvivalReceipt(receipt => { events.push(receipt); });
  const watch = watchBody(bot, [p.lid, p.feet, p.head]);
  const claimed = () => events.some(event => event.source === "hostile_reflex" && event.kind === "claim");
  let success: { status: "succeeded"; detail: string } | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await armHidePolicy(context, `Hide walls the shooter side and closes the pit (combat hide-shaft ${p.check})`);
    await summonShooter(context, p.shooter, tag, p.check === "arrows");
    if (p.check === "arrows") {
      assert.ok(await acknowledgedCommand(context, [], `run attribute @e[tag=${tag},limit=1] minecraft:movement_speed base set 0`), "shooter speed not set to 0");
    }
    // The hide claims the body from the hurt, exposed contact.
    await waitServerTicksOrStall(context, p.observeTicks, () => claimed() || watch.state.died);
    if (!watch.state.died) assert.ok(claimed(), `no hostile claim within ${p.observeTicks} ticks; receipts=${JSON.stringify(receiptsOf(events))}`);
    // The hide then holds 1,800 server ticks before its outcome; a pass that waits less never sees it.
    await waitServerTicksOrStall(context, p.observeTicks, () => outcomeOf(events) !== undefined || watch.state.died);
    const detail = p.check === "arrows" ? await checkArrows(context, p, watch, events)
      : p.check === "water" ? checkWater(bot, p, watch, events)
        : await checkHide(context, p, watch, events);
    success = { status: "succeeded", detail };
  } catch (error) {
    failure = { error };
  } finally {
    stopReceipts();
    watch.dispose();
    // The kill runs without the run's signal: an aborted run still clears its shooter.
    try { await acknowledgedCommand({ ...context, signal: undefined }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`); } catch (error) { failure ??= { error }; }
  }
  if (failure || !success) {
    const error = failure?.error;
    throw error instanceof Error ? error : new Error(`hide shaft ${p.check}: ${String(error)}`);
  }
  return success;
}
