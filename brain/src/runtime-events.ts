// What the brain reads of the runtime's recent events: the chat lines to it, the hits on it, its deaths and fight ends and its fight records, paged out of `read_recent_events`.
import { z } from "zod";
import { parseFightEvent, type FightRecord } from "./fight-record.ts";
import type { PlayerMessage } from "./runtime-client.ts";

/** One hit on the bot by a player (runtime event `hurt_by`): `direct` names what struck (an arrow), null when the player did;
 * `kind` is the damage type (`player_attack`, `arrow`), `near` the hostiles within 4 blocks, `lost` the health points the hit
 * took (0 when the health did not drop); the last three are absent on an older row. */
export interface HurtBy {
  readonly attacker: string;
  readonly direct: string | null;
  readonly kind?: string;
  readonly near?: readonly string[];
  readonly lost?: number;
  readonly at: number;
}

/** How one `fight_player` request of the bot ended (runtime event `fight_ended`); `at` is when it was recorded. */
export interface FightEnd {
  readonly kind: "fight";
  readonly target: string;
  readonly outcome: string;
  readonly hitsLanded: number;
  readonly at: number;
}

/** What happened to the bot in its fights: a hit on it, its death, the end of a fight of its own. */
export type CombatEvent = { readonly kind: "hurt"; readonly hurt: HurtBy } | { readonly kind: "death"; readonly at: number } | FightEnd;

/** What one read of the runtime's recent events holds for the brain. */
export interface RuntimeEvents {
  readonly messages: readonly PlayerMessage[];
  readonly hurts: readonly HurtBy[];
  /** The hits, deaths and fight ends, in the order read. */
  readonly combat: readonly CombatEvent[];
}

/** Largest page `read_recent_events` accepts. */
export const EVENT_PAGE = 100;

/** The hits among the combat events, in their order. */
export const hurtsOf = (combat: readonly CombatEvent[]): HurtBy[] => combat.flatMap((event) => (event.kind === "hurt" ? [event.hurt] : []));

const eventsSchema = z.object({
  result: z.object({
    events: z.array(z.object({ type: z.string(), payload: z.unknown(), observedAt: z.string().optional() })),
    remainingEventCount: z.number(),
  }),
});

const playerMessagePayloadSchema = z.object({
  username: z.string(),
  channel: z.enum(["chat", "whisper"]),
  direction: z.enum(["incoming", "outgoing"]),
  message: z.string(),
  addressed: z.boolean(),
  distance: z.number().optional(),
});

const hurtByPayloadSchema = z.object({
  attacker: z.string(),
  direct: z.string().nullable(),
  kind: z.string().optional(),
  near: z.array(z.string()).optional(),
  lost: z.number().nonnegative().optional(),
  at: z.number(),
});

const fightEndedPayloadSchema = z.object({ target: z.string(), outcome: z.string(), hitsLanded: z.number() });

/** The combat event a runtime event is, else null; a death or a fight end with no recorded time is none. */
function combatOf(event: { readonly type: string; readonly payload?: unknown; readonly observedAt?: string | undefined }): CombatEvent | null {
  if (event.type === "hurt_by") return { kind: "hurt", hurt: hurtByPayloadSchema.parse(event.payload) };
  if (event.observedAt === undefined) return null;
  const at = Date.parse(event.observedAt);
  if (event.type === "player_death") return { kind: "death", at };
  if (event.type !== "fight_ended") return null;
  const { target, outcome, hitsLanded } = fightEndedPayloadSchema.parse(event.payload);
  return { kind: "fight", target, outcome, hitsLanded, at };
}

/** Reads pages of `read_recent_events` (`call` returns the raw tool result for a page size) until none remain, handing each fight to `onFight` as its page is read (a later page that fails does not lose it); a reply of another shape throws. */
export async function readEventPages(call: (limit: number) => Promise<unknown>, onFight?: (fight: FightRecord) => void): Promise<RuntimeEvents> {
  const messages: PlayerMessage[] = [];
  const combat: CombatEvent[] = [];
  for (;;) {
    const { result } = eventsSchema.parse(await call(EVENT_PAGE));
    for (const event of result.events) {
      const fight = event.observedAt === undefined ? null : parseFightEvent(event.type, event.payload, event.observedAt);
      if (fight) onFight?.(fight);
      const fought = combatOf(event);
      if (fought !== null) {
        combat.push(fought);
        continue;
      }
      if (event.type !== "player_message") continue;
      const payload = playerMessagePayloadSchema.parse(event.payload);
      if (payload.direction !== "incoming") continue;
      messages.push({ username: payload.username, channel: payload.channel, message: payload.message, addressed: payload.addressed, ...(payload.distance !== undefined && { distance: payload.distance }) });
    }
    if (result.remainingEventCount === 0) return { messages, hurts: hurtsOf(combat), combat };
  }
}
