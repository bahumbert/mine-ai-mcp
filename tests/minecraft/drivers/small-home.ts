// The home scene: the brain builds a small home (`build` with the template and `own`, sent by a scripted model to the real Agent). The
// first call builds the walls and roof from the carried full blocks and ends with no door: B every wall and roof cell holds one of those
// blocks, C the home plot is 9 x 9 on the door. The second call, the same step with a carried birch door and oak sign, hangs both: D the
// door and the sign stand. Then the bot walks 5 or more blocks off and E the sign's claim is a structure claim over x and z door -4..+4,
// rows door -4..+10, read from the bot's own data (the claim check of `signs.ts` leaves the bot's own claims out). Each witness says
// what it read; the run also reports each phase's server ticks (read from the world age, which the client gets every 20 ticks) and
// whether the carried sign left the inventory before or after its block showed. The two build calls and B, C, D are in
// `home-scene.ts`; a scene with a `night` param builds the walls and roof only and runs that night (`home-night.ts`). A scene with
// `old_door` builds and hangs the home, then opens the cell over its door and has it closed again (`home-old-door.ts`).
import { tmpdir } from "node:os";
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import type { ScenarioContext } from "../scenario.ts";
import { reportBuildProgress } from "./build-progress.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { answerSpentScript } from "../bedtime/scripted-scene.ts";
import { NIGHT_MODES, runNightMode, type NightMode } from "./home-night.ts";
import { closeOldRoof } from "./home-old-door.ts";
import {
  buildShell, cellText, hangDoorAndSign, hangDoorThenSign, homeOf, homeParams, phaseSpans, plotBox, pollClaim, startListening, walkAway,
  type Bot, type Cell, type ClaimRead, type Home, type Scene,
} from "./home-scene.ts";

/** The bot's own claim rows and their sign cells, the claim check of `signs.ts` leaves them out. */
const OWN_CLAIMS_SQL = "SELECT c.kind, c.pending, c.min_x, c.min_y, c.min_z, c.max_x, c.max_y, c.max_z, s.block_x, s.block_y, s.block_z " +
  "FROM observed_signs s LEFT JOIN observed_claims c USING (sign_key)";

/** The sign's claim as the bot's data holds it now: what is wrong with it (null: it is the house's structure claim, E) and what was read. */
async function readClaim(scene: Scene, door: Cell, sign: Cell): Promise<ClaimRead> {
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

/**
 * The whole scene: the first call, its witnesses, the second call, its witnesses, the walk and the claim; each pushes to `found`.
 * `signLater`: the sign is got after the second call, and hangs with no build asked for it.
 */
async function runHome(scene: Scene, bot: Bot, home: Home, signLater: boolean, found: string[], signal: AbortSignal): Promise<void> {
  const { spans, span } = phaseSpans(bot);
  await startListening(scene, bot, signal);
  span("listen");
  await buildShell(scene, bot, home, found, signal);
  span("first build");
  await (signLater ? hangDoorThenSign : hangDoorAndSign)(scene, bot, home, found, signal);
  span("second build");
  await walkAway(scene, home.door, signal);
  span("walk");
  const claim = await pollClaim(bot, "E", () => readClaim(scene, home.door, home.sign), signal);
  span("claim");
  found.push(claim, `server ticks: ${spans.join(", ")}`);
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

/** The old home's scene: the home built and hung as in the home scene, then the cell over its door opened and closed again. */
async function runOldDoor(scene: Scene, bot: Bot, home: Home, found: string[], signal: AbortSignal): Promise<void> {
  const { spans, span } = phaseSpans(bot);
  await startListening(scene, bot, signal);
  span("listen");
  await buildShell(scene, bot, home, found, signal);
  span("first build");
  await hangDoorAndSign(scene, bot, home, found, signal);
  span("second build");
  await closeOldRoof(scene, bot, home, found, signal);
  span("roof closed and walk out");
  found.push(`server ticks: ${spans.join(", ")}`);
}

/** Runs the scene on the bare bot with the real Agent, its runtime and a scripted model. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { bot } = context;
  const signal = context.signal ?? new AbortController().signal;
  const params = homeParams(context.arena).extend({ night: z.enum(NIGHT_MODES).optional(), sign_later: z.boolean().default(false), old_door: z.boolean().default(false) }).parse(context.scenario.params);
  // The bot's data is in temporary storage: each run starts with no region, plot, sign or claim of an earlier one.
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const spent = answerSpentScript(scene.action);
  const found: string[] = [];
  let stopProgress: (() => void) | undefined;
  try {
    const home = homeOf(params.template, params.door, params.facing);
    // The house is laid from one cell: without its blocks the trial's stall rule reads that as standing still.
    stopProgress = reportBuildProgress(bot, home.plan, (reason) => context.progress(reason));
    if (params.night !== undefined) await runNight(scene, bot, home, params.night, found, signal);
    else if (params.old_door) await runOldDoor(scene, bot, home, found, signal);
    else await runHome(scene, bot, home, params.sign_later, found, signal);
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
