/**
 * The buried-head rig of the breath reflex's tests: a bot at (0.5, 64, 0.5) with its eyes at 65.62, so its head cell is
 * (0, 65, 0), and what the reflex did to it (digs, claims, outcomes, decisions).
 */
import { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { installNativeDigClock } from "../navigation/index.js";
import { attachBreathReflex } from "../survival/reflexes/breath.js";
import { type FakeClock, createFakeClock, itemOf } from "./fake-bot/index.js";
import { sendCellStates } from "./fake-bot/fake-server-digging.js";
import { waterFixture } from "./water.js";

export const HEAD = new Vec3(0, 65, 0);

export interface BuriedBodyOptions {
  readonly ticksPerSecond?: number;
  readonly timeOfDay?: number;
  /** The body moves as its controls say, by Mineflayer's physics engine: a bot that steps out of its cell. */
  readonly walks?: boolean;
}

/** A bot at (0.5, 64, 0.5) with a shovel in the bag and a block at its eyes, digging on the server's clock as the runtime's bot does. */
export function buriedBody(t: TestContext, block: string, { ticksPerSecond = 20, timeOfDay, walks = false }: BuriedBodyOptions = {}) {
  // Installed: the reflex's waits poll on the global timers, which only the mocked clock moves.
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const server = { ticksPerSecond, ...(timeOfDay === undefined ? {} : { timeOfDay }) };
  const fixture = waterFixture(t, {}, { clock }, { clock, server, simulatePhysics: walks });
  const { bot, harness, entity, reflex } = fixture;
  installNativeDigClock(bot);
  harness.inventory.updateSlot(37, itemOf(bot.registry, "stone_shovel"));
  entity.position.set(0.5, 64, 0.5);
  harness.world.setCell(HEAD, block);
  /** The server's tick at each finished dig. */
  const digs: number[] = [];
  bot.on("diggingCompleted", () => void digs.push(harness.server.gameTime));
  /** The client's block in the dug cell at each dig's start packet, and every dig packet's status. */
  const starts: string[] = [];
  const statuses: number[] = [];
  const startWaiters: Array<() => void> = [];
  const write = bot._client.write.bind(bot._client);
  bot._client.write = ((name: string, data: { status?: number; location?: Vec3 }) => {
    const dig = name === "block_dig" ? data.status : undefined;
    if (dig === 0) starts.push(bot.blockAt(data.location!)!.name);
    if (dig !== undefined) statuses.push(dig);
    write(name, data as never);
    if (dig === 0) for (const waiter of startWaiters) waiter();
  }) as typeof bot._client.write;
  const claims: string[] = [];
  const outcomes: Array<{ kind?: string; why?: string; limit?: string; at: number }> = [];
  const decisions: string[] = [];
  reflex.onTransition((event) => {
    const evidence = event.evidence as { response?: string; outcome?: { kind?: string; why?: string }; decision?: unknown };
    if (event.kind === "claim") claims.push(evidence.response!);
    if (event.kind === "outcome") outcomes.push({ ...evidence.outcome, at: harness.server.gameTime });
    if (event.kind === "decision") decisions.push(JSON.stringify(evidence.decision));
  });
  return {
    ...fixture, clock, digs, starts, statuses, claims, outcomes, decisions,
    onStart: (waiter: () => void) => void startWaiters.push(waiter),
    /**
     * A server block change at the head: the world's cell and the packet that tells the client. A stopgap written by hand:
     * a falling column landing in a dug cell waits for its contract check.
     */
    setHead: (name: string) => {
      harness.world.setCell(HEAD, name);
      sendCellStates(bot, harness.world, [HEAD]);
    },
    ticksMs: (ticks: number) => ticks * (1_000 / ticksPerSecond),
    [Symbol.dispose]: () => installed[Symbol.dispose](),
  };
}

export type BuriedBody = ReturnType<typeof buriedBody>;

/** Steps the fake clock 50 ms at a time (the reflex's waits poll on its timers) until `done`, or `limitMs` of fake time. */
export async function advanceUntil(clock: FakeClock, done: () => boolean, limitMs: number): Promise<void> {
  for (let elapsed = 0; !done() && elapsed < limitMs; elapsed += 50) await clock.advance(50);
}

/** Runs the reflex until it has answered or `limitMs` passed, then closes it. */
export async function reflexRun(body: BuriedBody, limitMs: number, done: () => boolean = () => body.outcomes.length > 0): Promise<void> {
  const control = attachBreathReflex(body.bot, body.reflex);
  await advanceUntil(body.clock, done, limitMs);
  await control[Symbol.asyncDispose]();
}
