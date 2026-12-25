// A trading objective set aside and resumed (plan 2026-12-24-wild-trade, note N3): it ends as already carried only when
// what it came for is carried, and says a trade brought it only when one did since it began.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { withoutPlaceSaid } from "../relations/places.ts";
import { newRelation } from "../relations/record.ts";
import type { TradeAsks } from "../relations/trading.ts";
import type { FakeRuntime } from "../testing.ts";
import { clockUntil, onClock, say, type Scope } from "./agent-fixtures.test.ts";
import { failedIronObjective, MIN, tradeFinished } from "./trade-fixtures.test.ts";

const OPENING = { open: true, to: ["Theo"], topic: "trade", length: "short", say: "Theo, want to trade?" };

type Bot = Awaited<ReturnType<typeof failedIronObjective>>;

const carry = (runtime: FakeRuntime, name: string, count: number): void => {
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory.filter((stack) => stack.name !== name), { name, count }] };
};

/**
 * A trading objective `objective` of Ayla's set aside by Steve's order once its ask is out; `meanwhile` runs while the order
 * does, and the order then ends. `before` arranges the bot ahead of the objective.
 */
async function setAsideAsk(clock: FakeClock, t: Scope, objective: string, meanwhile: (bot: Bot) => void, before: (bot: Bot) => void = () => {}): Promise<Bot> {
  const bot = await failedIronObjective(t);
  before(bot);
  bot.planner.reply({ objective, for: "trading" });
  bot.chat.reply(OPENING, { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 5 dirt", starts_now: true }, { gist: "An order came." }, { say: "Got it." }, OPENING);
  bot.action.hold()();
  bot.action.hold()();
  const answer = bot.action.hold();
  bot.action.reply({ done: "got the dirt" });
  await clockUntil(clock, () => bot.agent.conversation?.kind === "social");
  await bot.agent.handle(say("Steve", "Ayla, collect 5 dirt"));
  await clockUntil(clock, () => bot.action.requests.length >= 3);
  meanwhile(bot);
  answer();
  return bot;
}

/** Until the resumed objective has said its ask again, or ended. */
const askedAgainOrEnded = (clock: FakeClock, runtime: FakeRuntime, events: BrainEvent[]): Promise<void> =>
  clockUntil(clock, () => runtime.said.filter((line) => withoutPlaceSaid(line) === OPENING.say).length >= 2 || tradeFinished(events).length > 0, 60_000);

/** A done trade with Bruno that brought 3 iron_ingot `ago` ms before now. */
function loadTrade({ agent }: Bot, ago: number): void {
  const at = Date.now() - ago;
  const trade = { id: "Bruno-Ayla-1", partner: "Bruno", give: [{ item: "bread", count: 1 }], get: [{ item: "iron_ingot", count: 3 }], first: "them" as const, state: "done" as const, createdAt: at, agreedAt: at, receivedAt: at, gaveAt: at, received: [{ item: "iron_ingot", count: 3 }], endedAt: at, brokenBy: null, late: false, note: "", handedBack: [], gaveSome: [] };
  (agent as unknown as { relations: AgentRelations }).relations.book.load([{ ...newRelation("Bruno", Date.now(), 0), trades: [trade] }]);
}

test("iron asked for is carried once the ask resumes: it ends so, saying a trade brought it only when one did since it began", onClock(async (clock, t) => {
  const cases = [
    [0, "done: already carry iron_ingot; iron_ingot came in a trade with Bruno"],
    [null, "failed: already carry iron_ingot"],
    [20 * MIN, "failed: already carry iron_ingot"],
  ] as const;
  for (const [ago, ended] of cases) {
    const { events } = await setAsideAsk(clock, t, "ask Theo for iron", (bot) => {
      carry(bot.runtime, "iron_ingot", 3);
      if (ago !== null) loadTrade(bot, ago);
    });
    await clockUntil(clock, () => tradeFinished(events).length > 0, 60_000);
    assert.deepEqual(tradeFinished(events), [ended], `traded ${String(ago)} ms ago`);
  }
}));

test("house planks asked for: a few in the bag are not the item carried, and the ask resumes until the house's count is", onClock(async (clock, t) => {
  const houseNeedsPlanks = ({ agent, runtime }: Bot): void => {
    const { needs } = (agent as unknown as { asks: TradeAsks }).asks;
    const set = needs.setHouse.bind(needs);
    needs.setHouse = () => set([{ item: "oak_planks", count: 36, reason: "your house needs them" }]);
    carry(runtime, "oak_planks", 5);
  };
  for (const [held, ended] of [[35, []], [36, ["failed: already carry oak_planks"]]] as const) {
    const { events, runtime } = await setAsideAsk(clock, t, "ask Theo for oak_planks", (bot) => carry(bot.runtime, "oak_planks", held), houseNeedsPlanks);
    await askedAgainOrEnded(clock, runtime, events);
    assert.deepEqual(tradeFinished(events), ended, `${held} of 36 carried`);
  }
}));

test("an objective whose ask named only its offer goes on asking for the iron it came for, though that need was forgotten", onClock(async (clock, t) => {
  const { events, runtime } = await setAsideAsk(clock, t, "ask Theo to trade me 1 bread for some of my bread", ({ agent }) => {
    (agent as unknown as { asks: TradeAsks }).asks.needs.drop("iron_ingot");
  });
  await askedAgainOrEnded(clock, runtime, events);
  assert.deepEqual(tradeFinished(events), []);
}));
