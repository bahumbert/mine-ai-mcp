// A partner whose answer a village vote holds (collaboration S4) is left out of every choice of whom to trade with, for as long as the vote is open.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { newRelation, withSaid } from "./record.ts";
import { tradeHint } from "./trade-hint.ts";
import { heardNeeds, TradeAsks, tradeNeedsFacts, tradePlan, tradingPartners } from "./trading.ts";

const NOW = 10 * 60_000;
const HELD = "Theo has not answered yet";
const BREAD = [{ name: "bread", count: 10 }];
const IRON = { item: "iron_ingot", count: 1, reason: "you could not get it" };
const PARTNERS = ["Theo", "Bruno"];
const at = (x: number) => ({ x, y: 64, z: 0 });
const snapshot = { ...new FakeRuntime().snapshot, players: [{ username: "Theo", position: at(3) }, { username: "Bruno", position: at(5) }], inventory: BREAD };
/** Theo, whom the bot has talked with, who said it needs bread. */
const theo = { ...withSaid(newRelation("Theo", NOW, 0), [], ["bread"], NOW), talkedAt: NOW };

/** What each chooser offers now. */
function offered(asks: TradeAsks) {
  return {
    plan: tradePlan("ask Theo for iron_ingot", ["iron_ingot"], PARTNERS, asks, snapshot, NOW),
    partners: tradingPartners(PARTNERS, asks, NOW),
    needsLine: tradeNeedsFacts(["iron_ingot"], PARTNERS, asks, BREAD, NOW).partners,
    heard: heardNeeds([theo], BREAD, { now: NOW, wallNow: NOW }, 60, { asks }).map((need) => need.partner),
    hint: tradeHint({ records: [theo], snapshot, wants: [IRON], asks, isBot: () => true, now: NOW, wallNow: NOW, scoring: { temperament: { defaultOpinion: 0, halfLifeMinutes: 60 }, score: { bands: { hostile: -60, dislike: -20, like: 20, friend: 60 } } } as never, forgetMinutes: 60, bill: [], owed: [] })?.ask.map((bot) => bot.name) ?? [],
  };
}

test("a partner a vote holds is offered by no chooser while the vote is open, others are, and it is back once the vote is over", () => {
  let vote: string | null = HELD;
  const asks = new TradeAsks((partner) => (partner === "Theo" ? vote : null));

  assert.deepEqual(offered(asks), { plan: { want: ["iron_ingot"], partner: "Bruno" }, partners: ["Bruno"], needsLine: ["Bruno"], heard: [], hint: [] });
  vote = null;
  assert.deepEqual(offered(asks), { plan: { want: ["iron_ingot"], partner: "Theo" }, partners: PARTNERS, needsLine: PARTNERS, heard: ["Theo"], hint: ["Theo"] });
});

test("with nobody but a held partner to ask, the plan says which vote; a held partner counts as no refusal and drops no need", () => {
  const asks = new TradeAsks(() => HELD);
  assert.deepEqual(tradePlan("ask Theo for iron_ingot", ["iron_ingot"], ["Theo"], asks, snapshot, NOW), { failed: `no one to trade iron_ingot with: ${HELD}` });
  asks.needs.set([{ item: "iron_ingot", count: 1 }], NOW);
  asks.dropRefused(["Theo"], NOW);
  assert.deepEqual(asks.needs.current(NOW, []), ["iron_ingot"]);
  assert.equal(asks.refused.isRefused("Theo", ["iron_ingot"], NOW), false);
});
