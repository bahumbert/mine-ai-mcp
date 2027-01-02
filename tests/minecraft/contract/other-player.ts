/**
 * A second player on the server, for a check that measures what the bot hears of someone else: a real Mineflayer client on a real
 * server (found by the bot's own socket), moved and put in a game mode by the op bot's commands.
 */
import { once } from "node:events";
import mineflayer, { type Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { type FakeHarness, itemOf } from "../../../src/test-support/fake-bot/index.ts";
import { waitServerTicks } from "../drivers/server-ticks.ts";

/** The game modes a second player is put in. */
export type OtherPlayerMode = "survival" | "spectator";

/** A second player on the server: another client the bot hears of, not one a check acts through. */
export interface OtherPlayer {
  /** The server moves the player to `position` (a world position); the bot hears of it over the next ticks. */
  moveTo(position: Vec3): Promise<void>;
  /** The server puts the player in a game mode (`/gamemode`). */
  setGameMode(mode: OtherPlayerMode): Promise<void>;
  /** The player logs out. */
  leave(): Promise<void>;
  /** `/damage <name> <amount>` (type generic, no source): the player's health drops by `amount`; the client hears it in its metadata, the check waits for it. */
  hurt(amount: number): Promise<void>;
  /** `/kill <name>`: the player dies and the server brings them back with the same entity id (the check waits for the removal and the return). */
  kill(): Promise<void>;
  /**
   * The player takes the stack in slot `slot` of the container at `cell` (a world position, within reach of where the player
   * stands) into their own inventory: opens it, shift-clicks the slot and closes it. The check waits for what the bot hears.
   */
  takeFromContainer(cell: Vec3, slot: number): Promise<void>;
  /**
   * The player puts `stack` in slot `slot` (0-26) of the bot's main inventory (`/item replace`): the bot's inventory changing
   * on the server with no click of its own, as a floor pick-up does. The check waits for what the bot hears.
   */
  giveToBot(slot: number, stack: { readonly name: string; readonly count: number }): Promise<void>;
  /**
   * The player lies down in the bed whose foot block is at `cell` (a world position, within reach of where the player stands): the real client's
   * `sleep`, the server seats the player and the others hear of it. The check waits for what the bot hears.
   */
  sleepInBed(cell: Vec3): Promise<void>;
}

/** The first of the main inventory's 27 slots in the player's own window. */
const MAIN_SLOTS_START = 9;

/** A server answer reaches the fake client one slice after the packet that asked (`FakeServer.answer`). */
const ANSWER_SLICE_MS = 50;

/** The fake server's second player: joins two blocks from the bot, every command answered one slice later. */
export async function joinOnFake({ bot, clock, server, otherPlayers, combat, windows }: FakeHarness, name: string): Promise<OtherPlayer> {
  let joined: ReturnType<typeof otherPlayers.join> | undefined;
  server.answer(() => void (joined = otherPlayers.join(name, bot.entity.position.offset(2, 0, 0))));
  await clock.advance(ANSWER_SLICE_MS);
  const act = async (command: () => void) => {
    command();
    await clock.advance(ANSWER_SLICE_MS);
  };
  return {
    moveTo: (position) => act(() => joined!.moveTo(position)),
    setGameMode: (mode) => act(() => joined!.setGameMode(mode)),
    leave: () => act(() => joined!.leave()),
    // `/damage` on the server: a generic hurt of the player's entity, as the hurt window and the health metadata take it
    hurt: (amount) => act(() => combat.hurt(joined!.entity()!.id, null, amount)),
    kill: () => act(() => joined!.kill()),
    // The other player's own window is not the bot's: the bot hears only what left the container it may have open.
    takeFromContainer: (cell, slot) =>
      act(() =>
        server.answer(() => {
          const key = `${cell.x},${cell.y},${cell.z}`;
          windows.setContainerStacks(key, windows.containerStacks(key).filter((stack) => stack.slot !== slot));
        }),
      ),
    giveToBot: (slot, { name: item, count }) =>
      act(() => server.answer(() => windows.setPlayerSlot(MAIN_SLOTS_START + slot, itemOf(bot.registry, item, count)))),
    // Measured by `sleep-status-line` (the line); the seat's other answers are unmeasured (`seatOtherPlayer` in `fake-bot-sleep.ts`).
    sleepInBed: (cell) => act(() => joined!.sleepInBed(cell)),
  };
}

/** The wall bound of the second client's login (the server may be behind by seconds while another lane arranges). */
const JOIN_WALL_MS = 30_000;
/** How long the second player may take to stand by a container and hold its chunk after a teleport: under a scenario's still watchdog (520 ticks), so the error below is what fails it. */
const SEE_CONTAINER_TICKS = 200;
/** Within the server's reach of a block (4.5 blocks plus the 1 it adds), from the feet. */
const REACH_BLOCKS = 5;

/** Join as `name` the server `bot` is on; the player stands where the server puts it until `moveTo`. */
export async function joinOnServer(bot: Bot, name: string): Promise<OtherPlayer> {
  const socket = (bot._client as unknown as { socket: { remoteAddress: string; remotePort: number } }).socket;
  const player = mineflayer.createBot({ host: socket.remoteAddress, port: socket.remotePort, username: name, version: bot.version, auth: "offline" });
  player.on("error", () => {});
  try {
    // wall bound: a TCP login and spawn, which the server does not pace in ticks (S1)
    await once(player as never, "spawn", { signal: AbortSignal.timeout(JOIN_WALL_MS) });
  } catch (cause) {
    player.end();
    throw new Error(`${name} did not join within ${JOIN_WALL_MS} ms: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  // the last place the check moved the player to (null until it moves it)
  let standing: Vec3 | null = null;
  return {
    async moveTo(position: Vec3) {
      standing = position;
      bot.chat(`/tp ${name} ${position.x} ${position.y} ${position.z}`);
    },
    async setGameMode(mode) {
      bot.chat(`/gamemode ${mode} ${name}`);
    },
    async leave() {
      player.end();
    },
    async hurt(amount) {
      bot.chat(`/damage ${name} ${amount}`);
    },
    async kill() {
      bot.chat(`/kill ${name}`);
    },
    takeFromContainer: (cell, slot) => takeOnServer(player, cell, slot),
    async giveToBot(slot, { name: item, count }) {
      bot.chat(`/item replace entity ${bot.username} inventory.${slot} with minecraft:${item} ${count}`);
    },
    sleepInBed: (cell) => sleepOnServer(player, cell, standing),
  };
}

/** The real second player's bed use: waits until the bed stands in reach and holds its chunk, then `sleep` (Mineflayer's own checks and packet). */
async function sleepOnServer(player: Bot, cell: Vec3, standing: Vec3 | null): Promise<void> {
  // a spectator's bed use is ignored by the server, so the sleep waits for survival too (as the take does); and for the
  // teleport to the stand point: until then the client still has the spawn position, which may be within reach of the bed
  const ready = () =>
    player.game.gameMode === "survival" &&
    (standing === null || player.entity.position.distanceTo(standing) < 0.5) &&
    player.entity.position.distanceTo(cell) <= REACH_BLOCKS &&
    (player.blockAt(cell)?.name ?? "air") !== "air";
  // the game mode, the teleport and the chunk send are the server's work: counted in its ticks, with the stall bound of a stopped one
  const waited = await waitServerTicks(player, SEE_CONTAINER_TICKS, { until: ready });
  if (!ready()) throw new Error(`${player.username} (${player.game.gameMode}) could not reach the bed at ${cell} within ${SEE_CONTAINER_TICKS} server ticks (${waited}): put it in survival and move it there`);
  // what the server tells the sleeper about its bed use (chat and action bar), so a refusal names its reason
  const said: string[] = [];
  const onMessage = (message: { toString(): string }): void => {
    said.push(message.toString());
  };
  player.on("message", onMessage);
  try {
    await player.sleep(player.blockAt(cell)!);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${player.username} (${player.game.gameMode}) could not sleep in the bed at ${cell}: ${reason}; it heard: ${said.join(" | ") || "nothing"}`);
  } finally {
    player.off("message", onMessage);
  }
}

/** The real second player's take: waits until it stands by the container and holds its chunk, then opens, shift-clicks and closes. */
async function takeOnServer(player: Bot, cell: Vec3, slot: number): Promise<void> {
  // a spectator's click is ignored by the server (it only resends the window), so the take waits for survival too
  const ready = () => player.game.gameMode === "survival" && player.entity.position.distanceTo(cell) <= REACH_BLOCKS && (player.blockAt(cell)?.name ?? "air") !== "air";
  // the game mode, the teleport and the chunk send are the server's work: counted in its ticks, with the stall bound of a stopped one
  const waited = await waitServerTicks(player, SEE_CONTAINER_TICKS, { until: ready });
  if (!ready()) throw new Error(`${player.username} (${player.game.gameMode}) could not use the container at ${cell} within ${SEE_CONTAINER_TICKS} server ticks (${waited}): put it in survival and move it there`);
  const window = await player.openContainer(player.blockAt(cell)!);
  await player.clickWindow(slot, 0, 1);
  window.close();
}
