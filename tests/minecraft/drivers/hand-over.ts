import { z } from "zod";
import { dropItemResultSchema, viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import type { Bot } from "mineflayer";
import type { ClientCompletion } from "mine-labs/client";
import { withinItemPickupReach } from "../../../src/navigation/world/item-geometry.ts";
import { isItemEntity } from "../../../src/world/item-pickup.ts";
import { arenaCell } from "../arena/params.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { handOverRolesSchema, handOverRun, type HandOverRoles } from "./hand-over-roles.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { describeRest, pollWithinServerTicks, traceToss } from "./toss-trace.ts";

/** Physics ticks between two looks of the idle receiver at its inventory: a cadence, the budget is `receiver_wait_ticks` of server time. */
const RECEIVER_LOOK_EVERY_PHYSICS_TICKS = 10;

/** The refusal's codes: a giver that never gets a still recipient (`dropItemOutcomes.recipientMoving`), or one on a floor it cannot toss from (`recipientOutOfReach`), tosses nothing. */
const REFUSAL_CODES = { moving: "[DROP_RECIPIENT_MOVING]", out_of_reach: "[DROP_RECIPIENT_OUT_OF_REACH]", crowded: "[DROP_RECIPIENT_CROWDED]" } as const;

const paramsIn = (arena: ArenaFrame) => z.strictObject({
  /** Places in the scenario's `players` list. */
  ...handOverRolesSchema,
  item_name: z.string().min(1),
  count: z.number().int().positive(),
  /** How many the server announces the receiver took: fewer than `count` when its inventory has no room (a partial pickup is not announced: 0). */
  taken: z.number().int().nonnegative().optional(),
  /** What the receiver holds of the item when it is done; `count` unless it already held some. */
  receiver_holds: z.number().int().positive().optional(),
  /** How long the idle receiver watches its inventory for the items (server ticks, read from the world age). */
  receiver_wait_ticks: z.number().int().positive().default(200),
  /**
   * The receiver walks to each of `legs` in turn (cells, `x` `z` on the flat floor) before it stands (`then: stand`, and waits for
   * the items) or stops for good (`then: end`: it must hold none of the item, the giver having refused to toss). One far leg is
   * a walk with no pause for the giver to catch it in: a navigate call ends with the bot standing still for a moment.
   */
  receiver_walk: z.strictObject({ legs: z.array(arenaCell(arena)).min(1), then: z.enum(["stand", "end"]) }).optional(),
  /** `moving`: the giver must be refused with `[DROP_RECIPIENT_MOVING]` and toss nothing (the receiver never stands still); `out_of_reach`: with `[DROP_RECIPIENT_OUT_OF_REACH]` (the receiver stands still on a floor the giver cannot toss from); `crowded`: with `[DROP_RECIPIENT_CROWDED]` (other players all around the receiver). */
  giver_expects: z.enum(["taken", "moving", "out_of_reach", "crowded"]).default("taken"),
  /** The giver fails when its toss came to rest in the pickup box of any player but the receiver, whoever then won it (a race the server's tick order decides). */
  only_receiver_reaches: z.boolean().default(false),
  /** The giver logs `TOSS_TRACE` lines (its feet, velocity and look, the items near it, who collected one) from the `drop_item` call to 60 server ticks after its answer (`toss-trace.ts`). */
  trace: z.boolean().default(false),
  /** Physics ticks between two samples of the trace (5; 1 to see the ticks around the toss). */
  trace_every_ticks: z.number().int().positive().default(5),
  /** A measurement, not a test: both roles end `succeeded`, the giver with the outcome of its `drop_item` and the trace, the receiver with `TOSS_RESULT taken=... rest_dy=... rest_dist=...`. */
  measure: z.boolean().default(false),
});

type Params = z.output<ReturnType<typeof paramsIn>>;

/**
 * One driver for both declared players: the giver hands the items over with `drop_item` and `to_player` and must
 * report them taken; the receiver stands still and finishes when it holds them (or when its wait runs out, which the
 * scenario's `hasItem` goal then fails).
 */
export const run: ScenarioRun = handOverRun(paramsIn, give, receive);

async function give(context: ScenarioContext, params: Params, roles: HandOverRoles): Promise<ClientCompletion> {
  // The first inventory item is in the hand; the toss is the point of the scenario, not the hand check.
  const toss = () => context.call("drop_item", { items: [{ item_name: params.item_name, count: params.count }], to_player: roles.receiver, allow_equipped: true });
  using rest = watchRest(context.bot, params.item_name);
  const { value: output, lines } = params.trace
    ? await traceToss(context.bot, toss, params.trace_every_ticks)
    : { value: await toss(), lines: [] };
  if (params.only_receiver_reaches) {
    const failure = rest.failureFor(roles.receiver);
    if (failure) return { status: "failed", detail: `${failure}; ${output.summary}` };
  }
  if (params.measure) return { status: "succeeded", detail: [`TOSS_RESULT drop_item ${output.result.status}: ${output.summary}`, ...lines].join("\n") };
  if (params.giver_expects !== "taken") {
    const code = REFUSAL_CODES[params.giver_expects];
    const refused = output.result.status === "failed" && output.summary.includes(code);
    return { status: refused ? "succeeded" : "failed", detail: refused ? `Refused, nothing tossed; ${output.summary}` : `Expected ${code}; ${output.summary}` };
  }
  const result = dropItemResultSchema.parse(output.result);
  if (result.status !== "succeeded") return { status: "failed", detail: output.summary };
  const recipient = result.drop.recipient;
  const taken = params.taken ?? params.count;
  const whole = taken === params.count;
  const answered = recipient?.settled === true && recipient.collectedCount === taken && recipient.collected === whole;
  if (!answered) return { status: "failed", detail: `Expected ${taken} of ${params.count} taken and settled; ${output.summary}` };
  // What the receiver left lying is the giver's to pick back up, as the trade's hand-off does.
  const left = whole ? null : await context.call("pick_up_items", { item: params.item_name, radius: 8 });
  if (left && left.result.status !== "succeeded") return { status: "failed", detail: `Could not pick the rest back up; ${left.summary}` };
  return { status: "succeeded", detail: output.summary };
}

/** Follows the item entities of `itemName` that appear from now on; `failureFor` says who besides the receiver (and the giver, who walks off) reaches the last place one was seen, or null. */
function watchRest(bot: Bot, itemName: string): { failureFor(receiver: string): string | null } & Disposable {
  const before = new Set(Object.values(bot.entities).filter(isItemEntity).map((entity) => entity.id));
  let last: { x: number; y: number; z: number } | null = null;
  const onTick = (): void => {
    for (const entity of Object.values(bot.entities)) {
      if (!before.has(entity.id) && isItemEntity(entity) && entity.getDroppedItem()?.name === itemName) last = { x: entity.position.x, y: entity.position.y, z: entity.position.z };
    }
  };
  bot.on("physicsTick", onTick);
  return {
    failureFor(receiver) {
      if (last === null) return `Never saw the tossed ${itemName}`;
      const at = last;
      const others = Object.values(bot.players).filter((player) => player.entity && player.entity !== bot.entity && player.username !== receiver && withinItemPickupReach(player.entity.position, { position: at, width: 0.25, height: 0.25 }));
      return others.length === 0 ? null : `The toss rested at ${at.x.toFixed(2)} ${at.y.toFixed(2)} ${at.z.toFixed(2)}, in reach of ${others.map((player) => player.username).join(", ")}`;
    },
    [Symbol.dispose]: () => void bot.off("physicsTick", onTick),
  };
}

/** The receiver walks to each leg in turn; the failure of the first leg it could not walk, or null. */
async function walkLegs(context: ScenarioContext, walk: NonNullable<Params["receiver_walk"]>): Promise<string | null> {
  for (const cell of walk.legs) {
    const step = await context.call("navigate", { ...cell, range: 1, dig: false, scaffold: false });
    if (step.result.status !== "succeeded") return step.summary;
  }
  return null;
}

/** What the receiver holds of the item, and the `view_status` summary it read that from. */
async function seeHeld(context: ScenarioContext, itemName: string): Promise<{ held: number; summary: string }> {
  const seen = await context.call("view_status", {});
  const status = viewStatusResultSchema.parse(seen.result);
  const held = status.status === "succeeded"
    ? status.situation.inventory.stacks.filter((stack) => stack.name === itemName).reduce((sum, stack) => sum + stack.count, 0)
    : 0;
  return { held, summary: seen.summary };
}

async function receive(context: ScenarioContext, params: Params): Promise<ClientCompletion> {
  if (params.receiver_walk) {
    const failure = await walkLegs(context, params.receiver_walk);
    if (failure) return { status: "failed", detail: `The receiver could not walk: ${failure}` };
    if (params.receiver_walk.then === "end") {
      const { held } = await seeHeld(context, params.item_name);
      return held === 0 ? { status: "succeeded", detail: "Walked, holds none." } : { status: "failed", detail: `The receiver holds ${held} ${params.item_name}; nothing was to be tossed.` };
    }
  }
  if (params.giver_expects === "out_of_reach" || params.giver_expects === "crowded") {
    // The giver is refused and tosses nothing: this receiver stays still on its floor through the giver's whole wait, then holds none.
    await waitServerTicks(context.bot, params.receiver_wait_ticks);
    const { held } = await seeHeld(context, params.item_name);
    return held === 0 ? { status: "succeeded", detail: "Stood still, holds none." } : { status: "failed", detail: `The receiver holds ${held} ${params.item_name}; nothing was to be tossed.` };
  }
  let lastSeen = "";
  let lastHeld = 0;
  const wanted = params.receiver_holds ?? params.count;
  const polled = await pollWithinServerTicks(context.bot, params.receiver_wait_ticks, RECEIVER_LOOK_EVERY_PHYSICS_TICKS, async () => {
    const { held, summary } = await seeHeld(context, params.item_name);
    lastHeld = held;
    lastSeen = summary.match(/Position; [^;]*;|Dropped items[^;]*;[^;]*/gu)?.join(" ") ?? "";
    return held >= wanted ? held : undefined;
  });
  // The measure line carries what the receiver holds and where the item rests (`describeRest`), taken or not.
  if ("found" in polled) return { status: "succeeded", detail: params.measure ? `TOSS_RESULT taken=yes held=${polled.found} ${describeRest(context.bot)}` : `Holds ${polled.found} ${params.item_name}.` };
  if (params.measure) return { status: "succeeded", detail: `TOSS_RESULT taken=no held=${lastHeld} ${describeRest(context.bot)}` };
  return { status: "failed", detail: `Never held ${wanted} ${params.item_name}${polled.ended === "stalled" ? " (the world age stood still)" : ""}; last seen: ${lastSeen}` };
}
