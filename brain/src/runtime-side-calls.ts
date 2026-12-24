// The runtime calls that never take the body, so they run beside its work: calling off a fight, and the grants of another
// bot's chests (spec 2026-12-23-collab-s2a-chests D3).
import type { ChestAccessInput } from "#src/actions/chest-access/contract.ts";
import { callOffFightSchema } from "./runtime-reply-schemas.ts";
import { sayResultSchema } from "./runtime-schemas.ts";
import type { ActionStatus, ItemCount } from "./runtime-types.ts";

/** A grant from `owner` for `items` out of the owner's chests for `minutes`, or the end of every grant from `owner`. */
export type ChestAccess =
  | { readonly operation: "grant"; readonly owner: string; readonly items: readonly ItemCount[]; readonly minutes: number }
  | { readonly operation: "revoke"; readonly owner: string };

/** The runtime's side calls, as a brain sees them. */
export interface SideCallsRuntime {
  /**
   * Drops the foe mark on a player and ends a running `fight_player` against them (`call_off_fight`, a control action
   * that runs beside the fight, so it never waits for the body). Throws when the runtime cannot take it.
   */
  callOffFight(player: string): Promise<{ readonly wasMarked: boolean; readonly fightEnded: boolean }>;
  /** `chest_access`: records the grant an owner gave this bot, or ends the grants from an owner. */
  chestAccess(access: ChestAccess): Promise<{ readonly status: ActionStatus; readonly error: string | null }>;
}

type ToolCall = (name: string, args: Readonly<Record<string, unknown>>, rationale: string) => Promise<unknown>;

/** The tool's flat input for `access`: a grant is always a `take`, its items in the tool's own field names. */
function chestAccessInput(access: ChestAccess): ChestAccessInput {
  if (access.operation === "revoke") return { operation: "revoke", owner: access.owner };
  const items = access.items.map(({ item, count }) => ({ item_name: item, count }));
  return { operation: "grant", owner: access.owner, kind: "take", items, minutes: access.minutes };
}

export async function callOffFight(call: ToolCall, player: string): ReturnType<SideCallsRuntime["callOffFight"]> {
  const { result } = callOffFightSchema.parse(await call("call_off_fight", { player }, `Call off the fight with ${player}.`));
  if (result.status !== "succeeded") throw new Error(result.error ?? `call_off_fight ${result.status}`);
  return { wasMarked: result.wasMarked, fightEnded: result.fightEnded };
}

export async function writeChestAccess(call: ToolCall, access: ChestAccess): ReturnType<SideCallsRuntime["chestAccess"]> {
  const { result } = sayResultSchema.parse(await call("chest_access", { ...chestAccessInput(access) }, "Note what another bot lets me take from its chests."));
  return { status: result.status, error: result.error ?? null };
}
