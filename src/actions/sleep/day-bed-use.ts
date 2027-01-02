/** A bed used by day: what the server answers to the use (contract check `bed-day-respawn`) and what the action may conclude from it. */
import type { Bot, BotEvents } from "mineflayer";
import { Vec3 } from "vec3";
import { useBlockAt } from "../../world/item-use.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge } from "../../world/world-age.js";
import type { WorldBlock } from "../../world/index.js";
import { personalRespawnObservation, serverRespawnCells } from "../portal-entry/respawn-knowledge.js";
import { isBedBlock } from "./bed-placement.js";
import { bedHead } from "./bed-head.js";

const DAY_BED_WAIT = { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS } as const;
/** `bed.no_sleep` arrives as an action-bar line (contract check `bed-day-respawn`; the fake's `MESSAGE_NO_SLEEP`). */
const BED_NO_SLEEP_KEY = "block.minecraft.bed.no_sleep";
/** `bed.obstructed` arrives the same way (contract check `bed-day-respawn`; the fake's `MESSAGE_OBSTRUCTED`). */
const BED_OBSTRUCTED_KEY = "block.minecraft.bed.obstructed";
/** Every bed answer has this prefix; one the code does not name (e.g. occupied, too far away) still ends the wait. */
const BED_KEY_PREFIX = "block.minecraft.bed.";
/** Why a day bed use is not confirmed: the server's answer (or its silence) names the cause; no new guess about the bed. */
const UNCONFIRMED = "Respawn point is not confirmed: ";
const DAY_BED_OBSTRUCTED = `${UNCONFIRMED}the server says the bed is obstructed.`;
const DAY_BED_NO_NEW_POINT = `${UNCONFIRMED}the server sent no new respawn point, which it also does when your respawn point is already this bed.`;
const DAY_BED_NO_ANSWER = `${UNCONFIRMED}the server sent no answer to the bed use. Call sleep again.`;
const DAY_BED_CLOCK_STOPPED = `${UNCONFIRMED}the server's clock did not move, so the bed was not used. Call sleep again.`;
/** A bed use that was sent and then abandoned can still answer after the action releases the body (review R1, 2026-12-05). A cancel before the send sends nothing and is not recorded. */
const pendingDayBedUses = new WeakSet<Bot>();

/**
 * Whether the respawn the bot recorded is this bed: the same bed, not the same half (the lookup returns the nearest
 * half). A bed standing where the respawn bed was taken back counts too: the server kept its spawn there.
 */
function recordedRespawnIsBed(bot: Bot, bed: WorldBlock): boolean {
  if (serverRespawnCells(bot).some((cell) => bedHead(bed).equals(new Vec3(cell.x, cell.y, cell.z)))) return true;
  const recorded = personalRespawnObservation(bot)?.position;
  if (!recorded) return false;
  const block = bot.blockAt(new Vec3(recorded.x, recorded.y, recorded.z));
  return block !== null && isBedBlock(bot, block.name) && bedHead(block).equals(bedHead(bed));
}

/**
 * The server's acknowledgement measured by `bed-day-respawn` decides: `set_spawn` (system) confirms a new personal spawn (`"set"`).
 * The server sends it only when the spawn changes, so a repeated use answers `bed.no_sleep` alone: with the bot knowing this bed
 * holds its spawn (`recordedRespawnIsBed`) that is `"already"`; otherwise, or when no answer comes, it stays unconfirmed (2026-12-05, 2026-12-06).
 */
export async function useDayBedWithConfirmation(bot: Bot, bed: { readonly block: WorldBlock }, signal?: AbortSignal): Promise<"set" | "already"> {
  await drainPreviousDayBedUse(bot, signal);
  let confirmed = false;
  let refused = false;
  let obstructed = false;
  /** Another `block.minecraft.bed.*` answer (a key the code does not name): the server's own words, reported as they are. */
  let other: string | null = null;
  const onMessage: BotEvents["message"] = (line, position) => {
    if (position === "system" && line.translate === "block.minecraft.set_spawn") confirmed = true;
    if (position === "game_info" && line.translate === BED_NO_SLEEP_KEY) refused = true;
    if (position === "game_info" && line.translate === BED_OBSTRUCTED_KEY) obstructed = true;
    const key = line.translate;
    if (position === "game_info" && key?.startsWith(BED_KEY_PREFIX) && key !== BED_NO_SLEEP_KEY && key !== BED_OBSTRUCTED_KEY) other ??= key;
  };
  bot.on("message", onMessage);
  try {
    await useBlockAt(bot, bed.block, undefined, signal, () => pendingDayBedUses.add(bot));
    await waitForWorldAge(bot, SERVER_ANSWER_TICKS, {
      ...DAY_BED_WAIT, signal, until: () => confirmed || refused || obstructed || other !== null,
    });
    signal?.throwIfAborted();
    if (confirmed) return "set";
    if (obstructed) throw new Error(DAY_BED_OBSTRUCTED);
    if (refused) {
      if (recordedRespawnIsBed(bot, bed.block)) return "already";
      throw new Error(DAY_BED_NO_NEW_POINT);
    }
    if (other !== null) throw new Error(`${UNCONFIRMED}the server answered ${other}.`);
    throw new Error(DAY_BED_NO_ANSWER);
  } finally {
    bot.off("message", onMessage);
    // An answered use (any bed answer) has nothing left to arrive; only an unanswered one keeps its record.
    if (confirmed || refused || obstructed || other !== null) pendingDayBedUses.delete(bot);
  }
}

/** Drain an earlier sent bed use before subscribing for another bed; cancellation retains only data, never body ownership or observers. */
async function drainPreviousDayBedUse(bot: Bot, signal?: AbortSignal): Promise<void> {
  if (!pendingDayBedUses.has(bot)) return;
  // A fresh quiet window after the abandoned use was sent: even an already-expired use may answer late (review R1).
  const drained = await waitForWorldAge(bot, SERVER_ANSWER_TICKS, { ...DAY_BED_WAIT, signal });
  if (drained !== "moved") throw new Error(DAY_BED_CLOCK_STOPPED);
  pendingDayBedUses.delete(bot);
}
