// What a hand-off asks of the other side of the trade: the witness of a give to a character of this brain, and the wait for their side.
import type { Clock } from "../conversation/socialise.ts";
import type { Persona } from "../persona.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { TradeBoard } from "./board.ts";
import type { TradeController } from "./controller.ts";
import { awaitTheirSide, handoffOutcome, type Handoff, type HandoffEnd, type PartnerWitness, thrownEnd } from "./handoff.ts";
import type { ChestOfPartner, UnansweredDeposit } from "./partner-chest.ts";

export interface MeetingHost {
  readonly trades: TradeController;
  readonly persona: Persona;
  readonly clock: Clock;
  /** The board, when the hand-over with this partner is a meeting by walk: only the giver walks, to where the other waits. */
  readonly meeting: TradeBoard | undefined;
}

/** A trade's deposit the server never answered, until it is counted: by the giver's trades (memory only: a restart loses it). */
const unansweredDeposits = new WeakMap<TradeController, Map<string, UnansweredDeposit>>();

/** The unanswered deposit of one trade of `trades`, kept from one give to its retake. */
function unansweredOf(trades: TradeController, tradeId: string): ChestOfPartner["unanswered"] {
  const byTrade = unansweredDeposits.get(trades) ?? new Map<string, UnansweredDeposit>();
  unansweredDeposits.set(trades, byTrade);
  return { get: () => byTrade.get(tradeId), set: (deposit) => void (deposit === undefined ? byTrade.delete(tradeId) : byTrade.set(tradeId, deposit)) };
}

/** What a give to a character of this brain may ask of the partner: its own record of the trade, a call to come down, whether it can take goods, where it waits, and its chest while it is out of sight. */
export function partnerWitness(h: Extract<Handoff, { kind: "give" }>, { trades, persona, clock, meeting, board, log }: MeetingHost & { readonly board: TradeBoard; readonly log: (line: string) => void }): PartnerWitness {
  const onMyWay = (spot: Position): void => { trades.walkingTo(h.tradeId, spot); meeting?.onMyWay(h.tradeId, persona.username, h.partner); };
  const walk = meeting === undefined ? undefined : { spot: () => trades.waitSpot(h.tradeId), onMyWay };
  return {
    unclaimed: () => trades.unclaimedByPartner(h.tradeId), cannotReach: () => board.cannotReach(h.tradeId, persona.username, h.partner), blocked: () => board.cannotTake(h.partner), clock, log, ...(walk !== undefined && { walk }),
    chest: { find: (from) => board.chestOf(h.partner, from), left: (at, items) => board.leftInChest(h.tradeId, persona.username, h.partner, at, items), unanswered: unansweredOf(trades, h.tradeId) },
  };
}

/** The wait for their side: it ends when their payment is credited, at the bound, or when stopped; it never counts as a give. */
export async function awaitPayment(tradeId: string, partner: string, context: SkillContext, { trades, persona, clock, meeting }: MeetingHost): Promise<HandoffEnd> {
  let end: HandoffEnd;
  try {
    end = handoffOutcome(await awaitTheirSide(context, partner, {
      stillAwaiting: () => trades.awaits(tradeId), endedAs: () => trades.awaitOver(tradeId), clock, maxMs: Math.min(persona.settings.relations.startMinutes * 60_000, trades.payBackLeftMs(tradeId)), openingDistance: persona.settings.conversation.openingDistance,
      askedToCome: () => trades.askedToCome(tradeId), partnerBusy: () => trades.partnerBusy(tradeId),
      ...(meeting !== undefined && { tellSpot: (at: Position) => meeting.waitsAt(tradeId, persona.username, partner, at), comingMs: () => trades.comingLeftMs(tradeId) }),
    }));
  } catch (error) {
    end = thrownEnd(error);
  }
  // A dropped wait may only be set aside below a give or a collect: the controller learns it left the stack from the agent's next look.
  if (end.outcome !== "dropped") trades.awaitEnded(tradeId, end.outcome);
  return end;
}
