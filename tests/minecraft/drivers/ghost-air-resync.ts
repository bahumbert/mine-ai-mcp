import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/**
 * Corrections at the start spot that mean the server holds the bot there. Under the 8 of the runtime's ghost-block
 * watcher (`src/runtime/ghost-block.ts`), so it cannot have acted when the walk begins.
 */
const HELD_CORRECTIONS = 4;
/** A held body bobs by less than this under its start (N-0.08, N-0.23). */
const HELD_HEIGHT = 0.3;
/** A correction this close on x and z leaves the body at its start spot. */
const SAME_SPOT = 0.01;

const requestSchemaIn = (arena: ArenaFrame) => z.strictObject({
  /** Server ticks within which the setup must hold; the control counts a standing bot's corrections over as long. */
  heldWithinTicks: z.number().int().positive(),
  /** Each case: the navigate target after the cell under the bot (its client copy becomes air; the server keeps its block). */
  cases: z.array(z.strictObject({ target: arenaPoint(arena) })).min(1),
  /** The chest under the first case must stay shut: the resend must not use an item or open a container. */
  openedWindowsAllowed: z.number().int().nonnegative(),
});

/** Server ticks within which a body that just walked comes to rest. */
const REST_TICKS = 20;

/**
 * Whether the body comes to rest within REST_TICKS. A walk returns while the body still slides (1.21.4, 2026-12-26:
 * 0.025 blocks in about 4 client ticks), and a start spot read then is not where the server puts it back.
 */
async function cameToRest(context: ScenarioContext): Promise<boolean> {
  // Read through the entity at every look: physics gives it a new velocity object each tick (`prismarine-physics/index.js:856`).
  const atRest = () => context.bot.entity.velocity.x === 0 && context.bot.entity.velocity.z === 0;
  const waited = await waitServerTicks(context.bot, REST_TICKS, { ...(context.signal && { signal: context.signal }), until: atRest });
  return waited === "until";
}

/** Where a case starts: the resting body, and the cell that holds it up. */
function startSpot(context: ScenarioContext) {
  const body = context.client.body();
  return { x: body.x, y: body.y, z: body.z, support: new Vec3(Math.floor(body.x), Math.floor(body.y - 0.5), Math.floor(body.z)) };
}

type StartSpot = ReturnType<typeof startSpot>;

const keptHeight = (context: ScenarioContext, start: StartSpot) => Math.abs(context.client.body().y - start.y) < HELD_HEIGHT;
const clientReadsAir = (context: ScenarioContext, start: StartSpot) => context.bot.blockAt(start.support)?.boundingBox === "empty";

/** Count the server's "go back there" packets that leave the body at `start`, until `stop`. */
function countCorrections(context: ScenarioContext, start: StartSpot) {
  let count = 0;
  const onForcedMove = () => {
    const body = context.client.body();
    if (keptHeight(context, start) && Math.abs(body.x - start.x) < SAME_SPOT && Math.abs(body.z - start.z) < SAME_SPOT) count += 1;
  };
  context.bot.on("forcedMove", onForcedMove);
  return { count: () => count, stop: () => void context.bot.off("forcedMove", onForcedMove) };
}

/** The corrections heard at `start` within `ticks` server ticks, ending early once `enough` answers true. */
async function watchStartSpot(context: ScenarioContext, start: StartSpot, ticks: number, act?: () => Promise<void>, enough?: (count: number) => boolean) {
  const corrections = countCorrections(context, start);
  try {
    await act?.();
    const waited = await waitServerTicks(context.bot, ticks, {
      ...(context.signal && { signal: context.signal }),
      ...(enough && { until: () => enough(corrections.count()) }),
    });
    return { waited, corrections: corrections.count() };
  } finally {
    corrections.stop();
  }
}

type Held = { readonly detail: string; readonly failed: boolean };
const failed = (detail: string): Held => ({ detail, failed: true });

/**
 * The control, then the setup: a bot standing on real ground gets fewer corrections than the bar, then, its client's
 * support cell written as air, it is held once it got the bar's corrections, still reads air there and kept its height.
 */
async function holdOverGhostAir(context: ScenarioContext, start: StartSpot, ticks: number): Promise<Held> {
  const control = await watchStartSpot(context, start, ticks);
  if (control.waited === "stalled") return failed("the server's clock stood still during the control");
  if (control.corrections >= HELD_CORRECTIONS)
    return failed(`a bot standing on real ground got ${control.corrections} corrections in ${ticks} server ticks, so ${HELD_CORRECTIONS} cannot tell a held bot`);
  const { x, y, z } = start.support;
  const isHeld = (count: number) => count >= HELD_CORRECTIONS && clientReadsAir(context, start) && keptHeight(context, start);
  const hold = await watchStartSpot(context, start, ticks, () => context.client.setCell([x, y, z], 0), isHeld);
  if (hold.waited === "stalled") return failed("the server's clock stood still during the ghost-air hold");
  if (hold.waited === "until") return { detail: `held by ${hold.corrections} corrections (standing: ${control.corrections})`, failed: false };
  return failed(`the setup did not hold the bot in the air within ${ticks} server ticks: ${hold.corrections} corrections at the start spot, ` +
    `the client reads the support ${clientReadsAir(context, start) ? "as air" : "as solid"}, y ${context.client.body().y.toFixed(2)} from ${start.y.toFixed(2)}`);
}

/** The client's copy of the cell under the bot is air, the server's is solid: the bot hangs, then a navigate must free it. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { heldWithinTicks, cases, openedWindowsAllowed } = requestSchemaIn(context.arena).parse(context.scenario.params);
  const details: string[] = [];
  for (const [index, { target }] of cases.entries()) {
    if (!(await cameToRest(context))) return { status: "failed", detail: `case ${index}: the body did not come to rest within ${REST_TICKS} server ticks` };
    const start = startSpot(context);
    const held = await holdOverGhostAir(context, start, heldWithinTicks);
    if (held.failed) return { status: "failed", detail: `case ${index}: ${held.detail}` };
    const [x, y, z] = target;
    const walked = await context.call("navigate", { x, y, z, range: 1, dig: false });
    if (walked.result.status !== "succeeded") return { status: "failed", detail: `case ${index}: the navigate from the held stance read ${walked.result.status}: ${walked.summary}` };
    if (clientReadsAir(context, start)) return { status: "failed", detail: `case ${index}: the navigate succeeded but the client still reads the cell under the start as air` };
    details.push(`case ${index}: ${held.detail}, then ${walked.summary}`);
  }
  const opened = context.client.windowsOpened();
  if (opened > openedWindowsAllowed) return { status: "failed", detail: `the resend opened ${opened} container window(s); ${details.join("; ")}` };
  return { status: "succeeded", detail: details.join("; ") };
}
