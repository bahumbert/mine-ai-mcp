import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint, arenaX } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { STALE_AGE_TICKS } from "../../../src/world/world-age.ts";
import { boatNamed } from "./boat-state.ts";
import { waitServerTicks } from "./server-ticks.ts";

const requestSchemaIn = (arena: ArenaFrame) => z.strictObject({
  /** The far land the navigate is aimed at, over a sea the bot crosses by boat (on foot, in the control, over land). */
  target: arenaPoint(arena),
  /** The teleport comes once the bot sits in a boat (on foot: stands, in the control) and is past this x. */
  teleportPastX: arenaX(arena),
  /** Where the server puts the bot: the landing beside the sea, on the shore. */
  to: arenaPoint(arena),
  /** How many server ticks the bot is watched after the teleport: the hold of the scene, long enough for the writes the runs counted. */
  holdTicks: z.number().int().positive(),
  /** The control: on foot, the navigate is cancelled right after the teleport (a walk would move the bot off the landing). */
  onLand: z.boolean().default(false),
});

/** The navigate must settle this many server ticks after the teleport (S1: server ticks, not wall time). */
const SETTLE_TICKS = 100;
/** The next navigate goes this many blocks on along the shore from the landing. */
const NEXT_OFFSET_BLOCKS = 6;
/** A write for the old place is late this many server ticks after the teleport, plus the stale age (`STALE_AGE_TICKS`). */
const LATE_WRITE_TICKS = 3;
/** A position within this many blocks of the landing is the bot's own place, not the old one. */
const LANDING_BLOCKS = 2;
/** The seated wait goes in rounds of this many server ticks, and this many rounds at most. */
const ROUND_TICKS = 20;
const RIDE_ROUNDS = 60;
/** The server's text for a move it made: the ride names it, not a route or a stop. */
const MOVED_TEXT = /until the server moved the bot out of it/;
const LOG_LIMIT = 40;

type CallOutput = Awaited<ReturnType<ScenarioContext["call"]>>;

interface Packet {
  readonly dir: "in" | "out";
  readonly name: string;
  readonly age: number;
  /** `monotonicNow()` when the packet was seen: a measure for the report (the world age moves in jumps of 20), never a bound. */
  readonly ms: number;
  /** An outgoing write for the boat's place (`vehicle_move`), or a position far from the landing. */
  readonly oldPlace: boolean;
  /** The start of a chat packet's payload: the server's answer to the `/tp`. */
  readonly text?: string;
}

const CHAT_TEXT_CHARS = 160;

/**
 * Records the packets after the teleport: each outgoing write (the old place or not) and the server's incoming
 * position, passenger list and entity removals, in order, with the server's age. Returns the restore of the client.
 * (`bot._client.on` hears incoming packets only; the write is wrapped as `cancel-after-get-off.ts` does.)
 */
function watchPackets(bot: Bot, landing: readonly [number, number, number], packets: Packet[], armed: () => boolean): () => void {
  const client = bot._client;
  const write = client.write;
  const oldPlaceOf = (name: string, params: unknown): boolean => {
    if (name === "vehicle_move") return true;
    if (name !== "position" && name !== "position_look") return false;
    const { x, z } = params as { x: number; z: number };
    return Math.hypot(x - landing[0], z - landing[2]) > LANDING_BLOCKS;
  };
  client.write = function (this: unknown, name: string, params: unknown) {
    if (armed()) packets.push({ dir: "out", name, age: bot.time.age, ms: monotonicNow(), oldPlace: oldPlaceOf(name, params) });
    return write.call(client, name, params);
  } as typeof client.write;
  // The chat packets carry the server's answer to the /tp (a refusal names its cause): recorded with the others.
  const incoming = ["position", "set_passengers", "entity_destroy", "system_chat", "player_chat", "disguised_chat"].map((name) => {
    const listener = (data: unknown) => {
      if (!armed()) return;
      // A chat packet's text: its translation key (`commands.*`, a refusal's name) when it has one, else its start.
      const json = JSON.stringify(data);
      const key = /"translate":\{"type":"string","value":"([^"]+)"/.exec(json)?.[1];
      const text = name.endsWith("chat") ? (key ?? json.slice(0, CHAT_TEXT_CHARS)) : undefined;
      packets.push({ dir: "in", name, age: bot.time.age, ms: monotonicNow(), oldPlace: false, text });
    };
    client.on(name, listener);
    return { name, listener };
  });
  return () => {
    client.write = write;
    for (const { name, listener } of incoming) client.removeListener(name, listener);
  };
}

/** The order and the ages of the packets, the old-place writes marked `!`, for the result line and the report's table. */
function summarize(packets: readonly Packet[]): string {
  const counts = new Map<string, number>();
  for (const packet of packets) counts.set(`${packet.dir} ${packet.name}`, (counts.get(`${packet.dir} ${packet.name}`) ?? 0) + 1);
  const kinds = [...counts].map(([kind, n]) => `${kind} x${n}`).join(", ") || "none";
  const order = packets.slice(0, LOG_LIMIT).map((packet) => `${packet.dir} ${packet.name}@${packet.age}${packet.oldPlace ? "!" : ""}${packet.text === undefined ? "" : ` ${packet.text}`}`).join(", ") || "none";
  return `packets after the /tp (${kinds}): ${order}; ${gapBetweenPositionAndSeatClear(packets)}`;
}

/** The time the plan's rows b to d need: from the teleport's `position` to the passenger list that clears the seat, in ms. */
function gapBetweenPositionAndSeatClear(packets: readonly Packet[]): string {
  const position = packets.find((packet) => packet.dir === "in" && packet.name === "position");
  const list = packets.find((packet) => packet.dir === "in" && packet.name === "set_passengers");
  if (position === undefined || list === undefined) return "position to set_passengers: not both seen";
  return `position to set_passengers ${Math.round(list.ms - position.ms)} ms`;
}

/**
 * A boat ride the server moves the bot out of, by `/tp` (or on foot, the control): the ride must stop rowing at once,
 * write nothing for the old place, and let the server's word stand: no kick seen, the navigate settled with
 * the move named, the bot at the landing and seated in nothing, and the next navigate walking on from there.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { target: [tx, ty, tz], teleportPastX, to: [lx, ly, lz], holdTicks, onLand } = requestSchemaIn(context.arena).parse(context.scenario.params);
  const { bot } = context;
  const landing: [number, number, number] = [lx, ly, lz];
  const packets: Packet[] = [];
  let armed = false;
  // Holders, not `let`s: a callback's assignment is invisible to TypeScript's narrowing at the checks below.
  const flags: { kicked?: string; ended: boolean } = { ended: false };
  const settle: { out?: CallOutput; age: number } = { age: 0 };
  const onKicked = (reason: unknown) => { flags.kicked ??= String(reason); };
  const onEnd = () => { flags.ended = true; };
  const unwatch = watchPackets(bot, landing, packets, () => armed);
  bot.on("kicked", onKicked);
  bot.on("end", onEnd);
  try {
    const first = context.call("navigate", { x: tx, y: ty, z: tz, range: 2 });
    first.then((out) => { settle.out = out; settle.age = bot.time.age; }, () => {});
    const onRide = () => (onLand || boatNamed(bot.entity.vehicle?.name)) && bot.entity.position.x > teleportPastX;
    for (let round = 0; !onRide(); round++) {
      if (settle.out !== undefined) return { status: "failed", detail: `the navigate ended before the teleport: ${settle.out.summary}` };
      if (round === RIDE_ROUNDS) return { status: "failed", detail: "the bot never sat in a boat past the teleport line" };
      if (await waitServerTicks(bot, ROUND_TICKS, { until: onRide }) === "stalled") return { status: "failed", detail: "the server's clock stood still" };
    }

    const teleportAge = bot.time.age;
    armed = true;
    bot.chat(`/tp @s ${lx} ${ly} ${lz}`);
    if (onLand) await context.call("cancel_foreground_action", { reason: "scenario cancel at the teleport, on foot" });
    if (await waitServerTicks(bot, holdTicks, { until: () => flags.kicked !== undefined || flags.ended }) === "stalled") {
      return { status: "failed", detail: "the server's clock stood still" };
    }

    const log = summarize(packets);
    if (flags.kicked !== undefined) return { status: "failed", detail: `the server kicked the client after the move: ${flags.kicked}; ${log}` };
    if (flags.ended) return { status: "failed", detail: `the connection ended after the move; ${log}` };
    const late = packets.filter((packet) => packet.dir === "out" && packet.oldPlace && packet.age >= teleportAge + LATE_WRITE_TICKS + STALE_AGE_TICKS);
    if (late.length > 0) {
      const at = bot.entity.position;
      const seat = bot.entity.vehicle?.name ?? "none";
      return { status: "failed", detail: `${late.length} writes for the old place after the move, the first at age ${late[0]!.age} (teleport at ${teleportAge}); the bot stands at ${at.x.toFixed(1)} ${at.y.toFixed(1)} ${at.z.toFixed(1)}, seat ${seat}; ${log}` };
    }
    const out = settle.out;
    if (out === undefined) return { status: "failed", detail: `the navigate did not settle within ${holdTicks} server ticks of the move; ${log}` };
    if (settle.age - teleportAge > SETTLE_TICKS) {
      return { status: "failed", detail: `the navigate settled ${settle.age - teleportAge} server ticks after the move, over ${SETTLE_TICKS}: ${out.summary}` };
    }
    if (onLand) {
      if (out.result.status !== "cancelled") return { status: "failed", detail: `the navigate read ${out.result.status} at the cancel: ${out.summary}` };
    } else {
      if (out.result.status === "succeeded") return { status: "failed", detail: `the navigate succeeded though the server moved the bot: ${out.summary}` };
      if (!MOVED_TEXT.test(out.summary)) return { status: "failed", detail: `the navigate does not name the move: ${out.summary}` };
    }
    const gap = Math.hypot(bot.entity.position.x - lx, bot.entity.position.y - ly, bot.entity.position.z - lz);
    if (gap > LANDING_BLOCKS) return { status: "failed", detail: `the bot stands ${gap.toFixed(1)} blocks from the landing, not at it: ${out.summary}` };
    if (bot.entity.vehicle !== null) return { status: "failed", detail: `the bot still sits in ${bot.entity.vehicle.name} after the move: ${out.summary}` };

    // The next navigate walks on from the landing: a server still holding the bot there fails it by [SERVER_HELD_POSITION].
    // The navigate schema takes whole blocks: the landing's half-block centre is floored (range 2 absorbs it).
    const next = await context.call("navigate", { x: Math.floor(lx), y: ly, z: Math.floor(lz + NEXT_OFFSET_BLOCKS), range: 2 });
    if (next.result.status !== "succeeded") {
      return { status: "failed", detail: `the navigate after the move read ${next.result.status} (${next.result.error ?? "no error text"}): ${next.summary}; first: ${out.summary}` };
    }
    return { status: "succeeded", detail: `moved off at age ${teleportAge}; ${log}; then ${next.summary}` };
  } finally {
    unwatch();
    bot.removeListener("kicked", onKicked);
    bot.removeListener("end", onEnd);
  }
}
