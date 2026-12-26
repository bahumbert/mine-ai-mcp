// A give that gathers, crafts or walks for what it lacks, with a partner beside her who owes the same item: what each action brings is hers, what the partner hands over meanwhile is their payment.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { ItemCount } from "../runtime-client.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { transfersOf } from "../testing-containers.ts";
import type { FakeRuntime } from "../testing.ts";
import { agentFor, clockUntil, noChanceTalkSettings, onClock, others, talkOptions } from "./agent-fixtures.test.ts";
import { MIN, tradingRuntime } from "./trade-fixtures.test.ts";

const LOGS_OF_BRUNO: ItemCount[] = [{ item: "oak_log", count: 5 }];

/** What one of her actions does: how long it lasts, what it brings, and what it answers (`undefined`: it answers nothing). */
interface Action { readonly ms: number; readonly brings: number; readonly result?: Readonly<Record<string, unknown>>; readonly error?: string; /** It is cut: no result, this checkpoint. */ readonly cut?: Readonly<Record<string, unknown>> }

/** The answer of a `collect_block`: the bag's gain, a payment among it, and the blocks broken. */
const collected = (gained: number, blocksBroken: number) => ({ status: gained >= 8 ? "succeeded" : "failed", collected: { requested: 8, gained, gainedByItem: { oak_log: gained }, blocksBroken, brokenAt: [] } });

/**
 * Ayla owes Theo 8 of `item` and holds none. Bruno, beside her, owes her 5 of it: he pays `paysAt` ms into her first `tool`
 * action (never when null) and is out of sight 1 s later when he `goes`. She paid him first when `sheFirst`.
 */
async function besideBruno(clock: FakeClock, t: Parameters<typeof agentFor>[0], o: { readonly item: string; readonly tool: string; readonly action: Action; readonly paysAt: number | null; readonly goes?: boolean; readonly sheFirst?: boolean; readonly prepare?: (runtime: FakeRuntime) => void }) {
  const runtime = tradingRuntime();
  runtime.simulateInventory = true;
  const theo = { username: "Theo", position: { x: 2, y: 64, z: 0 } };
  const bruno = { username: "Bruno", position: { x: 1, y: 64, z: 0 } };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "apple", count: 2 }, { name: o.item, count: 8 }], players: [theo, bruno] };
  o.prepare?.(runtime);
  const pay = async (): Promise<void> => {
    await clock.sleep(o.paysAt ?? 0);
    runtime.addItem(o.item, 5);
    await clock.sleep(1_000);
    if (o.goes === true) runtime.snapshot = { ...runtime.snapshot, players: [theo] };
  };
  const submit = runtime.submit.bind(runtime);
  let started = 0;
  runtime.submit = async (tool, input) => {
    if (tool !== o.tool || input.operation === "inspect" || started++ > 0) return submit(tool, input);
    if (o.paysAt !== null) void pay();
    await clock.sleep(o.action.ms);
    runtime.addItem(o.item, o.action.brings);
    if (o.action.cut !== undefined) return { state: "settled", actionId: "first", status: "cancelled", error: "cut", checkpoint: o.action.cut };
    return { state: "settled", actionId: "first", status: o.action.error === undefined ? "succeeded" : "failed", error: o.action.error ?? null, ...(o.action.result !== undefined && { result: o.action.result }) };
  };
  const { agent } = agentFor(t, runtime, { settings: noChanceTalkSettings() }, talkOptions({ otherAgents: others("Vex"), random: () => 0 }));
  await clock.advance(1_000);
  const { relations } = agent as unknown as { relations: AgentRelations };
  await relations.ownStock(runtime.snapshot);
  const agree = (partner: string, trade: object) => relations.decided({ say: "", route: "talk", request: "", trade } as Parameters<AgentRelations["decided"]>[0], partner, runtime.snapshot, { heardAt: Date.now() });
  await agree("Bruno", { action: "accept", give: [{ item: "apple", count: 2 }], get: [{ item: o.item, count: 5 }], first: o.sheFirst === true ? "me" : "them" });
  if (o.sheFirst === true) await clockUntil(clock, () => runtime.submitted.some((call) => call.tool === "drop_item"), MIN);
  await clock.advance(2_000);
  await agree("Theo", { action: "accept", give: [{ item: o.item, count: 8 }], get: [{ item: "iron_ingot", count: 4 }], first: "me" });
  runtime.addItem(o.item, -8);
  await clockUntil(clock, () => started > 0, 2 * MIN);
  return { runtime, relations, bruno: () => relations.book.trades().find((trade) => trade.partner === "Bruno") };
}

/** She carries the wheat and the table for 8 bread. */
function bakes(runtime: FakeRuntime): void {
  runtime.recipes = { bread: { makes: 1, needs: [{ item: "wheat", count: 3 }] } };
  runtime.addItem("wheat", 24);
  runtime.addItem("crafting_table", 1);
}

const NO_MORE ="[NO_BLOCKS] no more oak_log within 64 blocks";
for (const { how, action, paysAt, goes = false, paid } of [
  { how: "8 gathered, he pays nothing", action: { ms: 6_000, brings: 8, result: collected(8, 8) }, paysAt: null, paid: [] },
  { how: "8 gathered, his 5 come meanwhile", action: { ms: 6_000, brings: 8, result: collected(13, 8) }, paysAt: 1_000, paid: LOGS_OF_BRUNO },
  { how: "3 gathered: his 5 end the gathering", action: { ms: 6_000, brings: 3, result: collected(8, 3) }, paysAt: 1_000, paid: LOGS_OF_BRUNO },
  { how: "none found in 60 s, he paid at 5 s and is gone since", action: { ms: 60_000, brings: 0, result: collected(5, 0), error: NO_MORE }, paysAt: 5_000, goes: true, paid: LOGS_OF_BRUNO },
  { how: "it fails and answers nothing", action: { ms: 6_000, brings: 0, error: NO_MORE }, paysAt: 1_000, paid: LOGS_OF_BRUNO },
] satisfies readonly { readonly how: string; readonly action: Action; readonly paysAt: number | null; readonly goes?: boolean; readonly paid: readonly ItemCount[] }[]) {
  test(`oak_log she gathers for Theo pays nothing of Bruno's 5, and what he hands over does: ${how}`, onClock(async (clock, t) => {
    const { bruno } = await besideBruno(clock, t, { item: "oak_log", tool: "collect_block", action, paysAt, goes });
    await clock.advance(action.ms + 5_000);
    assert.deepEqual(bruno()?.received, paid);
  }));
}

const OWN_GOODS: readonly { readonly how: string; readonly item: string; readonly tool?: string; readonly action: Action; readonly paysAt?: number; readonly paid?: readonly ItemCount[]; readonly prepare: (runtime: FakeRuntime) => void }[] = [
  { how: "8 coal from 3 ores with fortune", item: "coal", action: { ms: 6_000, brings: 8, result: { status: "succeeded", collected: { requested: 8, gained: 8, gainedByItem: { coal: 8 }, blocksBroken: 3, brokenAt: [], fortune: true } } },
    prepare: (runtime) => { runtime.dropSources = { coal: [{ block: "coal_ore", chance: 1, planted: false }] }; runtime.addItem("iron_pickaxe", 1); } },
  { how: "8 berries from 3 bushes", item: "sweet_berries", action: { ms: 6_000, brings: 8, result: { status: "succeeded", collected: { requested: 8, gained: 8, gainedByItem: { sweet_berries: 8 }, blocksBroken: 3, brokenAt: [] } } },
    prepare: (runtime) => { runtime.dropSources = { sweet_berries: [{ block: "sweet_berry_bush", chance: 1, planted: false }] }; } },
  { how: "a craft cut after 6 of 8 bread", item: "bread", tool: "craft_item", action: { ms: 6_000, brings: 6, cut: { phase: "crafting", items: [{ item: "bread", initial: 0, current: 6, gained: 6, requested: 8, crafted: 6 }] } }, prepare: bakes },
  { how: "a craft cut after 6 of 8 bread, his 5 came meanwhile", item: "bread", tool: "craft_item", paysAt: 1_000, paid: [{ item: "bread", count: 5 }], action: { ms: 6_000, brings: 6, cut: { phase: "crafting", items: [{ item: "bread", initial: 0, current: 11, gained: 11, requested: 8, crafted: 6 }] } }, prepare: bakes },
];
for (const { how, item, tool = "collect_block", action, paysAt = null, paid = [], prepare } of OWN_GOODS) {
  test(`what she brings for Theo is hers, not Bruno's payment: ${how}`, onClock(async (clock, t) => {
    const { bruno } = await besideBruno(clock, t, { item, tool, action, paysAt, prepare });
    await clock.advance(action.ms + 5_000);
    assert.deepEqual(bruno()?.received, paid);
  }));
}

test("Bruno's 5 bread, handed over while she walks to a chest beyond the near ones, are his payment and the chest's 8 are hers", onClock(async (clock, t) => {
  let inspected = 0;
  const { bruno, runtime } = await besideBruno(clock, t, {
    item: "bread", tool: "use_container", paysAt: null, action: { ms: 1_000, brings: 8, result: transfersOf([{ item: "bread", requested: 8, transferred: 8 }]) },
    prepare: (fake) => {
      const query = fake.queryBotData.bind(fake);
      fake.queryBotData = async (sql) => sql.includes("'bread'") ? [[120, 64, 0, "chest", "bread", 9]] : query(sql);
      const submit = fake.submit.bind(fake);
      fake.submit = async (tool, input) => {
        if (tool === "use_container" && input.operation === "inspect" && inspected++ === 0) {
          await clock.sleep(1_000);
          fake.addItem("bread", 5);
          await clock.sleep(3_000);
        }
        return submit(tool, input);
      };
    },
  });
  await clock.advance(10_000);
  assert.ok(runtime.submitted.some((call) => call.input.operation === "inspect" && call.input.x === 120));
  assert.deepEqual(bruno()?.received, [{ item: "bread", count: 5 }]);
}));

test("a partner whose time runs out while an action of hers has not answered for his goods is not blamed: they are counted when it ends", onClock(async (clock, t) => {
  const ms = 3 * MIN;
  const { bruno, relations, runtime } = await besideBruno(clock, t, { item: "oak_log", tool: "collect_block", sheFirst: true, paysAt: 1_000, action: { ms, brings: 0, result: collected(5, 0), error: NO_MORE } });
  await clock.advance(5_000);
  const settings = relations.trades as unknown as { deps: { settings: { payBackMinutes: number } } };
  const { payBackMinutes } = settings.deps.settings;
  Object.assign(settings.deps, { settings: { ...settings.deps.settings, payBackMinutes: 0.1 } });
  await clock.advance(10_000);
  assert.equal(bruno()?.state, "i_gave", "her gathering still runs");
  Object.assign(settings.deps, { settings: { ...settings.deps.settings, payBackMinutes } });
  await clock.advance(ms);
  assert.deepEqual([bruno()?.state, bruno()?.received], ["done", LOGS_OF_BRUNO]);
  assert.ok(runtime.submitted.length > 0);
}));
