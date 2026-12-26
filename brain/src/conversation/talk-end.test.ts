// A talk that is over stays over (spec 2026-12-23-talk-ends): a closed partner's next line opens no record until the window passes.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { agentFor, clockUntil, onClock, others, say, type Scope, talkOptions, toAyla } from "../agent/agent-fixtures.test.ts";
import { ACCEPT, ACCEPT_THEO, THEO_OFFER, tradingRuntime } from "../agent/trade-fixtures.test.ts";
import type { GistInput, GistPartner, OpeningDecision, OpeningInput } from "../mind.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { type BoardPeer, TradeBoard } from "../relations/board.ts";
import type { Trade } from "../relations/types.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { ConversationBudget, ConversationController, type ControllerDeps, type ConversationEvent, type ConversationMemory, type OpenFacts } from "./controller.ts";

const signal = new AbortController().signal;
const TRADE_INTENT = { kind: "trade" as const, want: ["iron_ingot"], offer: [{ item: "oak_log", count: 32 }] };

/** A line a bot said, to the names it holds: delivered by {@link World.deliver}. */
interface Outgoing {
  readonly from: string;
  readonly to: readonly string[];
  readonly text: string;
}

const at = (blocks: number): Position => ({ x: blocks, y: 64, z: 0 });

/** Facts of a bot at the origin with the named others at the given blocks (a call or a look). */
function facts(others: readonly (readonly [string, number])[]): OpenFacts & { readonly busy: boolean } {
  const snapshot: BotSnapshot = { ...new FakeRuntime().snapshot, position: at(0), players: others.map(([username, blocks]) => ({ username, position: at(blocks) })) };
  return { snapshot, activity: "idle", lately: [], lastFailed: null, busy: false };
}

/** One character of the world: its controller, the journal, memories and logs it wrote, and the gists and judgments it made. */
class Bot {
  readonly journal: ConversationEvent[] = [];
  readonly memories: ConversationMemory[] = [];
  readonly logs: string[] = [];
  readonly gistsAsked = { count: 0 };
  readonly judged: (readonly GistPartner[])[] = [];
  readonly controller: ConversationController;

  constructor(readonly name: string, world: World, options: WorldOptions) {
    const { mind: inner } = scriptedMind();
    const mind = Object.assign(Object.create(inner) as typeof inner, {
      openConversation: async (input: OpeningInput): Promise<OpeningDecision> => {
        const to = input.near.map((near) => near.username);
        return { open: true, to, topic: "the mine", length: "short" as const, say: `${to.join(" and ")}, hello from ${name}` };
      },
      sumUpConversation: async (input: GistInput) => {
        this.gistsAsked.count += 1;
        return { gist: "Talked.", partners: input.others.map((other) => ({ name: other, nudge: null, has: [], needs: [] })) };
      },
    });
    const deps: ControllerDeps = {
      self: name, persona: testPersona(), mind, budget: world.budget, modelFree: () => true, talkRange: 64, random: () => 0,
      now: () => world.clock.now, wallNow: () => world.clock.now,
      speak: async (text, to) => { world.outbox.push({ from: name, to, text }); },
      journal: (event) => this.journal.push(event), memorize: (memory) => this.memories.push(memory), log: (line) => this.logs.push(line),
      history: () => [], isAgent: (other) => world.isAgent(other), ...(options.localized !== undefined && { localized: options.localized }),
      offerWaitsFrom: (other) => world.offers.has(`${other}>${name}`),
      tradeOver: (partner, sinceWallMs) => (world.tradesEnded.get(partner) ?? -Infinity) < sinceWallMs ? null : world.paid.has(partner) ? "paid" : "ended",
      ...(options.relations === true && { relations: { blocksFor: () => [], openingLines: () => [], asked: () => {}, talked: () => {}, ended: (partners) => this.judged.push([...partners]) } }),
    };
    this.controller = new ConversationController(deps);
  }
}

/** `relations`: each bot judges its talks; `localized`: a server whose chat carries a limited distance (the Localized Chat mod), where a far partner is called. */
interface WorldOptions {
  readonly relations?: boolean;
  readonly localized?: boolean;
}

/** Bots of one brain sharing one budget and one monotonic clock; `agents` are the names the others count as bots (the rest are players). */
class World {
  readonly clock = { now: 1_000_000 };
  readonly budget = new ConversationBudget(9);
  readonly outbox: Outgoing[] = [];
  readonly bots = new Map<string, Bot>();
  /** `from>to` pairs with a proposal open on the trade board. */
  readonly offers = new Set<string>();
  /** Partner name to the wall time its trade ended, with nothing left to do between the two (the conversation's `tradeOver`). */
  readonly tradesEnded = new Map<string, number>();
  /** Partner names whose ended trade both sides paid. */
  readonly paid = new Set<string>();

  constructor(names: readonly string[], private readonly agents: readonly string[] = names, options: WorldOptions = {}) {
    for (const name of names) this.bots.set(name, new Bot(name, this, options));
  }

  isAgent(name: string): boolean {
    return this.agents.some((agent) => agent.toLowerCase() === name.toLowerCase());
  }

  bot(name: string): Bot {
    const bot = this.bots.get(name);
    assert.ok(bot !== undefined, `no bot ${name}`);
    return bot;
  }

  /** Hands a line to each name it holds: every one hears it as a chat line naming all its names. */
  deliver(line: Outgoing): void {
    for (const to of line.to) this.bot(to).controller.heard(line.from, line.text, line.to, "chat");
  }

  /** Looks at every bot with the others `apart` blocks away, as a tick does. */
  async tickAll(apart: number): Promise<void> {
    for (const bot of this.bots.values()) {
      const others = [...this.bots.keys()].filter((name) => name !== bot.name).map((name) => [name, apart] as const);
      await bot.controller.tick(facts(others).snapshot, signal);
    }
  }

  /**
   * Delivers each spoken line to the names it holds. A line that reaches a bot which is a member after hearing it is one
   * decision: 5 s pass, that bot says `said(close)` and its reply is queued. Ticks after every line. Stops when nothing is
   * queued or after 200 lines.
   */
  async pump(close: boolean, apart: number): Promise<{ readonly decisions: number; readonly lines: number }> {
    let decisions = 0;
    let lines = 0;
    while (this.outbox.length > 0 && lines < 200) {
      const line = this.outbox.shift()!;
      lines += 1;
      for (const to of line.to) {
        const bot = this.bot(to);
        this.deliver({ from: line.from, to: [to], text: line.text });
        if (bot.controller.isMember(line.from)) {
          decisions += 1;
          this.clock.now += 5_000;
          bot.controller.said(close, line.from, signal);
          this.outbox.push({ from: to, to: [line.from], text: `${line.from}, reply ${decisions} from ${to}` });
        }
      }
      await this.tickAll(apart);
    }
    return { decisions, lines };
  }

  /** Every bot's end is journaled and remembered (its gist may take a model call). */
  async settle(): Promise<void> {
    for (const bot of this.bots.values()) await bot.controller.finished();
  }

  /** How many lines were refused as a closed talk's partner, across the bots. */
  refusals(): number {
    return [...this.bots.values()].reduce((sum, bot) => sum + bot.logs.filter((line) => line.includes("not opened again")).length, 0);
  }

  openedRows(name: string): number {
    return this.bot(name).journal.filter((row) => row.event === "opened").length;
  }
}

/** Ayla opens a talk to Theo at 10 blocks and each says goodbye: both talks are over. */
async function goodbyeTalk(w: World): Promise<void> {
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  assert.equal(await ayla.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true);
  w.deliver(w.outbox.shift()!);
  theo.said(true);
  w.outbox.push({ from: "Theo", to: ["Ayla"], text: "Ayla, bye" });
  w.deliver(w.outbox.shift()!);
  ayla.said(true);
  await w.settle();
  assert.equal(ayla.current, null);
  assert.equal(theo.current, null);
}

test("a partner that always says goodbye gets one answer", async () => {
  const w = new World(["Ayla", "Theo"]);
  assert.equal(await w.bot("Ayla").controller.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true);
  const { decisions } = await w.pump(true, 10);
  await w.settle();
  assert.equal(decisions, 2, "Theo's goodbye, then Ayla's");
  assert.equal(w.bot("Ayla").controller.current, null);
  assert.equal(w.bot("Theo").controller.current, null);
  assert.equal(w.refusals(), 1, "Ayla's last line is refused once");
});

test("a partner that never closes ends at the cap, once", async () => {
  const w = new World(["Ayla", "Theo"]);
  assert.equal(await w.bot("Ayla").controller.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true);
  const { decisions } = await w.pump(false, 10);
  await w.settle();
  assert.ok(decisions <= 26, `decisions ${decisions} at most 26`);
  assert.equal(w.openedRows("Ayla"), 1);
  assert.equal(w.openedRows("Theo"), 1);
});

test("a far talk between two bots ends by silence: both are free and the next opening goes through", async () => {
  const w = new World(["Ayla", "Theo", "Cleo"]);
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  assert.equal(await ayla.maybeOpen(facts([["Theo", 90]]), signal), true, "a chance opening to a bot 90 blocks off");
  w.deliver(w.outbox.shift()!);
  w.clock.now += 59_999;
  await w.tickAll(90);
  assert.notEqual(ayla.current, null, "kept 90 blocks off past the 20 s range end");
  assert.notEqual(theo.current, null);
  w.clock.now += 1;
  await w.tickAll(90);
  await w.settle();
  assert.equal(ayla.current, null);
  assert.equal(theo.current, null);
  assert.deepEqual(w.bot("Ayla").journal.map((row) => row.reason ?? row.event), ["opened", "silence"]);
  assert.equal(w.budget.active, 0);
  assert.equal(await ayla.openSocial("Cleo", at(10), facts([["Cleo", 10]]), signal), true, "the next opening");
});

test("out of range on a chat with a distance ends", async () => {
  const w = new World(["Ayla", "Theo"], undefined, { localized: true });
  assert.equal(await w.bot("Ayla").controller.openSocial("Theo", at(200), facts([["Theo", 200]]), signal), true, "opened by call");
  const { lines } = await w.pump(false, 200);
  await w.settle();
  assert.ok(lines < 12, `the pump empties under 12 lines, ran ${lines}`);
  assert.ok(w.openedRows("Ayla") <= 2 && w.openedRows("Theo") <= 2, "at most 2 opened rows a side");
});

test("a player's line opens a talk at once", async () => {
  const w = new World(["Ayla"], []);
  const ayla = w.bot("Ayla").controller;
  ayla.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  ayla.end("goodbye");
  await w.settle();
  w.clock.now += 1;
  ayla.heard("Theo", "Ayla, you there?", ["Ayla"], "chat");
  assert.notEqual(ayla.current, null, "a player is not refused after a goodbye");
  assert.deepEqual(ayla.current?.members, ["Ayla", "Theo"]);
});

test("the window bounds it", async () => {
  const w = new World(["Ayla"], ["Theo"]);
  const ayla = w.bot("Ayla").controller;
  ayla.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  ayla.end("goodbye");
  await w.settle();
  w.clock.now += 59_999;
  ayla.heard("Theo", "Ayla, still there?", ["Ayla"], "chat");
  assert.equal(ayla.current, null, "refused at +59 999");
  w.clock.now += 59_999;
  ayla.heard("Theo", "Ayla, hello?", ["Ayla"], "chat");
  assert.equal(ayla.current, null, "refused again at +119 998: the refusal renewed the window");
  w.clock.now += 60_000;
  ayla.heard("Theo", "Ayla, hello again?", ["Ayla"], "chat");
  assert.notEqual(ayla.current, null, "opens at +179 998");
  assert.equal(w.refusals(), 2);
});

/** How each talk end treats the partner's next line: `closes` refuses it for the window, else it opens a talk. */
const ENDS = [
  { name: "taken over with two lines", reason: "taken_over", lines: 2, call: false, closes: false },
  { name: "silence after one heard line", reason: "silence", lines: 1, call: false, closes: false },
  { name: "cap after one heard line", reason: "cap", lines: 1, call: false, closes: false },
  { name: "silence after two lines", reason: "silence", lines: 2, call: false, closes: true },
  { name: "cap after two lines", reason: "cap", lines: 2, call: false, closes: true },
  { name: "a call ended by silence", reason: "silence", lines: 2, call: true, closes: false },
  { name: "a call ended by the cap", reason: "cap", lines: 2, call: true, closes: true },
] as const;

for (const row of ENDS) {
  test(`${row.name}: the partner's next line ${row.closes ? "is refused" : "opens a talk"}`, async () => {
    // A call exists only where chat carries a limited distance: there a far partner is called over.
    const w = new World(["Ayla", "Theo"], undefined, { localized: row.call });
    const ayla = w.bot("Ayla").controller;
    const theo = w.bot("Theo").controller;
    if (row.call) {
      assert.equal(await ayla.openSocial("Theo", at(100), facts([["Theo", 100]]), signal), true, "a call");
      w.deliver(w.outbox.shift()!);
      theo.said(false);
      w.outbox.push({ from: "Theo", to: ["Ayla"], text: "Ayla, hi back" });
      w.deliver(w.outbox.shift()!);
    } else {
      ayla.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
      if (row.lines === 2) ayla.said(false, "Theo");
    }
    ayla.end(row.reason);
    await w.settle();
    w.clock.now += 1;
    ayla.heard("Theo", "Ayla, again", ["Ayla"], "chat");
    if (row.closes) {
      assert.equal(ayla.current, null, "refused: the talk closed its partner");
      assert.equal(w.refusals(), 1);
    } else {
      assert.notEqual(ayla.current, null, "opened: the talk closed nothing");
    }
  });
}

test("a deliberate opening is answered soon after a goodbye", async () => {
  const w = new World(["Ayla", "Theo"]);
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  await goodbyeTalk(w);

  w.clock.now += 1_000;
  assert.equal(await ayla.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true, "a deliberate opening");
  w.deliver(w.outbox.shift()!);
  assert.equal(theo.isMember("Ayla"), true, "Theo answers the deliberate opening at once");
  theo.said(true);
  await w.settle();
  w.outbox.push({ from: "Ayla", to: ["Theo"], text: "Theo, one more thing" });
  w.deliver(w.outbox.shift()!);
  assert.equal(theo.current, null, "the next line that noted nothing is refused");
});

test("the carried ask is heard after the partner's goodbye", async () => {
  const w = new World(["Ayla", "Theo"]);
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  assert.equal(await ayla.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true);
  w.deliver(w.outbox.shift()!);
  theo.said(true);
  w.outbox.push({ from: "Theo", to: ["Ayla"], text: "Ayla, bye" });
  w.deliver(w.outbox.shift()!);
  assert.equal(ayla.isMember("Theo"), true, "Ayla is still in the talk");
  ayla.carryIntent("Theo", TRADE_INTENT);
  assert.deepEqual(ayla.facts()?.intent, { ...TRADE_INTENT, partner: "Theo" }, "the carried ask is shown");
  ayla.said(false, null, undefined, () => true); // her reply asks Theo
  w.outbox.push({ from: "Ayla", to: ["Theo"], text: "Theo, 32 oak logs for iron?" });
  w.deliver(w.outbox.shift()!);
  assert.notEqual(theo.current, null, "the ask opens a talk at Theo");
});

test("a partner who comes after the call ran out is answered", async () => {
  const w = new World(["Ayla", "Theo"], undefined, { localized: true });
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  assert.equal(await ayla.openSocial("Theo", at(200), facts([["Theo", 200]]), signal), true, "a call");
  w.deliver(w.outbox.shift()!);
  theo.said(false);
  w.outbox.push({ from: "Theo", to: ["Ayla"], text: "Ayla, hi back" });
  w.deliver(w.outbox.shift()!);
  w.clock.now += 60_000;
  ayla.end("out_of_range");
  await w.settle();
  w.clock.now += 10_000;
  w.outbox.push({ from: "Theo", to: ["Ayla"], text: "Ayla, I am here now" });
  w.deliver(w.outbox.shift()!);
  assert.notEqual(ayla.current, null, "Theo at +70 000 is answered: the call's window ran out, it closed nothing");
});

test("three in one talk: the one who said goodbye closes only the partner who spoke to her", async () => {
  const w = new World(["Ayla", "Theo", "Cleo"]);
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  const cleo = w.bot("Cleo").controller;
  assert.equal(await ayla.maybeOpen(facts([["Theo", 3], ["Cleo", 3]]), signal), true, "a chance talk with Theo and Cleo");
  w.deliver(w.outbox.shift()!);
  theo.said(false);
  w.outbox.push({ from: "Theo", to: ["Ayla"], text: "Ayla, hi" });
  w.deliver(w.outbox.shift()!);
  ayla.said(true);
  await w.settle();
  assert.equal(ayla.current, null, "Ayla's goodbye ends her talk");
  const theoBefore = theo.current?.lines ?? -1;
  const cleoBefore = cleo.current?.lines ?? -1;
  w.deliver({ from: "Ayla", to: ["Theo", "Cleo"], text: "Theo and Cleo, bye" });
  assert.notEqual(theo.current, null, "Theo's talk goes on");
  assert.notEqual(cleo.current, null, "Cleo's talk goes on");
  assert.equal(theo.current?.lines, theoBefore + 1, "Theo's count goes on unbroken");
  assert.equal(cleo.current?.lines, cleoBefore + 1, "Cleo's count goes on unbroken");
  w.clock.now += 20_000;
  ayla.heard("Cleo", "Ayla, hi again", ["Ayla"], "chat");
  assert.notEqual(ayla.current, null, "Cleo's first line 20 s later opens a talk at Ayla");
  assert.equal(ayla.isMember("Cleo"), true);
});

test("two open at once, then goodbye: the pump empties with at most 2 opened rows a side", async () => {
  const w = new World(["Ayla", "Theo"]);
  assert.equal(await w.bot("Ayla").controller.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true);
  assert.equal(await w.bot("Theo").controller.openSocial("Ayla", at(10), facts([["Ayla", 10]]), signal), true);
  await w.pump(true, 10);
  await w.settle();
  assert.equal(w.outbox.length, 0);
  assert.ok(w.openedRows("Ayla") <= 2 && w.openedRows("Theo") <= 2);
});

test("one gist and one judgment a side: the goodbye ends each talk once", async () => {
  const w = new World(["Ayla", "Theo"], undefined, { relations: true });
  await goodbyeTalk(w);
  for (const name of ["Ayla", "Theo"]) {
    const bot = w.bot(name);
    assert.equal(bot.gistsAsked.count, 1, `${name}: one gist call`);
    assert.equal(bot.memories.filter((memory) => memory.kind === "conversation").length, 1, `${name}: one memory`);
    assert.equal(bot.judged.length, 1, `${name}: one relations judgment`);
  }
});

test("a deliberate call after a goodbye is answered at once", async () => {
  const w = new World(["Ayla", "Theo"], undefined, { localized: true });
  const ayla = w.bot("Ayla").controller;
  const theo = w.bot("Theo").controller;
  await goodbyeTalk(w);
  w.clock.now += 1_000;
  assert.equal(await ayla.openSocial("Theo", at(100), facts([["Theo", 100]]), signal), true, "a deliberate call, by call");
  w.deliver(w.outbox.shift()!);
  assert.equal(theo.isMember("Ayla"), true, "Theo answers the deliberate call at once");
});

test("a restarted bot opens as before: the partner's line opens a talk after a recalled one", () => {
  const w = new World(["Ayla"], ["Theo"]);
  const ayla = w.bot("Ayla").controller;
  ayla.recalled([{ members: ["Theo"], topic: "the farm", gist: "Talked about the farm.", endedAt: new Date(w.clock.now).toISOString() }]);
  ayla.heard("Theo", "Ayla, hi", ["Ayla"], "chat");
  assert.notEqual(ayla.current, null, "a recalled talk blocks nothing");
});

/** Theo says goodbye to Ayla's line, so his talk with her is closed; then her offer to him is on the board. */
async function offerAfterGoodbye(options: WorldOptions = {}): Promise<{ readonly w: World; readonly theo: ConversationController }> {
  const w = new World(["Ayla", "Theo"], undefined, options);
  const theo = w.bot("Theo").controller;
  theo.heard("Ayla", "Theo, iron?", ["Theo"], "chat");
  theo.said(true);
  await w.settle();
  w.offers.add("Ayla>Theo");
  return { w, theo };
}

test("an offer after a goodbye gets one line through: five counter-offers end", async () => {
  const { w, theo } = await offerAfterGoodbye();
  theo.heard("Ayla", "Theo, 10 bread for 3 iron?", ["Theo"], "chat");
  assert.notEqual(theo.current, null, "the offer line opens a talk");
  theo.said(true);
  await w.settle();
  for (let i = 1; i <= 5; i += 1) {
    w.clock.now += 5_000;
    theo.heard("Ayla", `Theo, then ${10 - i} bread for 3 iron?`, ["Theo"], "chat");
    assert.equal(theo.current, null, `counter-offer ${i} refused`);
  }
  assert.equal(w.refusals(), 5);
});

test("two bots that each say goodbye to each offer stop after one line each", async () => {
  const w = new World(["Ayla", "Theo"]);
  await goodbyeTalk(w);
  w.offers.add("Ayla>Theo").add("Theo>Ayla");
  w.outbox.push({ from: "Ayla", to: ["Theo"], text: "Theo, 10 bread for 3 iron?" });
  const { decisions } = await w.pump(true, 10);
  await w.settle();
  assert.equal(decisions, 2, "one line let through at each");
  assert.equal(w.outbox.length, 0);
});

test("the talk the offer line opened ends by silence, not a goodbye: the partner still gets no second offer line", async () => {
  const { w, theo } = await offerAfterGoodbye();
  theo.heard("Ayla", "Theo, 10 bread for 3 iron?", ["Theo"], "chat");
  theo.said(false, "Ayla");
  w.clock.now += 60_000;
  await w.tickAll(5);
  await w.settle();
  assert.equal(theo.current, null, "ended by silence");
  w.clock.now += 1;
  theo.heard("Ayla", "Theo, 9 bread then?", ["Theo"], "chat");
  assert.equal(theo.current, null, "refused: the offer line of this closed talk was used");
});

test("after the pair was quiet for the window, or after a deliberate opening, a later goodbye lets one offer line through again", async () => {
  const resets = [
    { name: "quiet for the window", reset: (w: World) => { w.clock.now += 60_000; } },
    { name: "a deliberate opening", reset: (w: World) => { w.budget.noteOpening("Ayla", ["Theo"]); } },
  ];
  for (const { name, reset } of resets) {
    const { w, theo } = await offerAfterGoodbye();
    theo.heard("Ayla", "Theo, 10 bread for 3 iron?", ["Theo"], "chat");
    theo.said(true);
    await w.settle();
    reset(w);
    theo.heard("Ayla", "Theo, got a minute?", ["Theo"], "chat");
    assert.notEqual(theo.current, null, `${name}: a new talk`);
    theo.said(true);
    await w.settle();
    w.clock.now += 5_000;
    theo.heard("Ayla", "Theo, 8 bread for 3 iron?", ["Theo"], "chat");
    assert.notEqual(theo.current, null, `${name}: its goodbye lets one offer line through`);
  }
});

test("with a chat distance an offer on the board lets no line through: no talk shows it", async () => {
  const { theo } = await offerAfterGoodbye({ localized: true });
  theo.heard("Ayla", "Theo, 10 bread for 3 iron?", ["Theo"], "chat");
  assert.equal(theo.current, null);
});

/** Ayla in a talk with Theo that both have spoken in: her opening and his answer. */
async function talkWithTheo(): Promise<{ readonly w: World; readonly ayla: ConversationController }> {
  const w = new World(["Ayla", "Theo"]);
  const ayla = w.bot("Ayla").controller;
  assert.equal(await ayla.openSocial("Theo", at(10), facts([["Theo", 10]]), signal), true);
  ayla.heard("Theo", "Ayla, here you are", ["Ayla"], "chat");
  return { w, ayla };
}

/** One more line each way: hers, then Theo's. */
function lineEachWay(ayla: ConversationController): void {
  ayla.said(false, "Theo");
  ayla.heard("Theo", "Ayla, thanks", ["Ayla"], "chat");
}

test("a talk whose trade both paid says so two lines later, unless an ask is not yet said", async () => {
  const { w, ayla } = await talkWithTheo();
  w.clock.now += 1_000;
  w.tradesEnded.set("Theo", w.clock.now);
  w.paid.add("Theo");
  assert.equal(goodbyeAsked(ayla), "none", "no line since the trade ended");
  ayla.said(false, "Theo");
  assert.equal(goodbyeAsked(ayla), "none", "one line since");
  ayla.heard("Theo", "Ayla, thanks", ["Ayla"], "chat");
  assert.deepEqual([ayla.facts()?.iAmOpener, goodbyeAsked(ayla)], [true, "paid"], "two lines since");
  ayla.carryIntent("Theo", TRADE_INTENT);
  assert.equal(goodbyeAsked(ayla), "none", "the carried ask is not yet said");
  ayla.releaseIntent();
  assert.equal(goodbyeAsked(ayla), "paid");
});

/** The goodbye her talk facts ask for: none, the plain one, or the one after both paid. */
function goodbyeAsked(talks: ConversationController): "none" | "plain" | "paid" {
  const facts = talks.facts();
  if (facts?.bothPaid === true) return "paid";
  return facts?.sayGoodbye === true ? "plain" : "none";
}

test("the bot that did not open the talk is told both paid too", async () => {
  const { w } = await talkWithTheo();
  const theo = w.bot("Theo").controller;
  theo.heard("Ayla", "Theo, done then", ["Theo"], "chat");
  w.tradesEnded.set("Ayla", w.clock.now);
  w.paid.add("Ayla");
  assert.equal(goodbyeAsked(theo), "none", "no line since the trade ended");
  theo.said(false, "Ayla");
  theo.heard("Ayla", "Theo, thanks", ["Theo"], "chat");
  assert.deepEqual([theo.facts()?.iAmOpener, goodbyeAsked(theo)], [false, "paid"]);
});

test("the look of a tick notes the trade's end, so the two lines count from there", async () => {
  const { w, ayla } = await talkWithTheo();
  w.tradesEnded.set("Theo", w.clock.now);
  await ayla.tick(facts([["Theo", 10]]).snapshot, signal);
  lineEachWay(ayla);
  assert.equal(ayla.facts()?.sayGoodbye, true);
});

test("a trade that is no longer over clears the note: the two lines count again from the next end", async () => {
  const { w, ayla } = await talkWithTheo();
  w.tradesEnded.set("Theo", w.clock.now);
  ayla.facts();
  lineEachWay(ayla);
  w.tradesEnded.delete("Theo");
  assert.equal(ayla.facts()?.sayGoodbye, false, "a new offer or order is between them");
  w.tradesEnded.set("Theo", w.clock.now);
  assert.equal(ayla.facts()?.sayGoodbye, false, "counted anew");
  lineEachWay(ayla);
  assert.equal(ayla.facts()?.sayGoodbye, true);
});

interface AfterTrade {
  readonly theoIsBot?: boolean;
  /** What still stands between them after the trade ended. */
  readonly left?: "offer" | "order";
  readonly trade?: boolean;
  /** How long before the talk began the trade ended; absent: it ends during the talk. */
  readonly endedMsBeforeTalk?: number;
  /** How the trade ended; absent: done. */
  readonly ended?: Partial<Trade>;
  /** A second, later-created trade of the partner, ended before the talk began. */
  readonly laterTradeEndedBefore?: boolean;
  /** A second proposal of hers that was declined after the first trade ended: it never was agreed. */
  readonly declinedAfter?: boolean;
  /** An older trade the partner broke and still owes for, under the one that ended. */
  readonly olderDebt?: boolean;
}

/** The second trade of the partner that {@link AfterTrade} asks for, beside the ended one; null for none. */
function secondTrade(o: AfterTrade, endedAt: number, startedWall: number): Partial<Trade> | null {
  if (o.laterTradeEndedBefore === true) return { state: "cancelled", endedAt: startedWall - 1 };
  if (o.olderDebt === true) return { state: "broken", brokenBy: "them", received: [], endedAt: startedWall - 1 };
  return o.declinedAfter === true ? { state: "cancelled", agreedAt: null, endedAt: endedAt + 1 } : null;
}

/** A running Ayla whose talk with Theo began with their trade, which is then ended: two lines later, the goodbye her talk facts ask for. */
async function sayGoodbyeAfterTrade(clock: FakeClock, scope: Scope, o: AfterTrade = {}): Promise<"none" | "plain" | "paid"> {
  const board = new TradeBoard();
  const { agent, chat, action } = agentFor(scope, tradingRuntime(), {}, talkOptions({ tradeBoard: board, otherAgents: o.theoIsBot === false ? others() : others("Theo") }));
  const { relations, talks } = agent as unknown as { relations: AgentRelations; talks: ConversationController };
  chat.reply(o.trade === false ? { ...toAyla, say: "Hi." } : ACCEPT_THEO);
  await clock.settle(agent.handle(say("Theo", "Ayla, take the deal")), 60_000);
  if (o.trade !== false) {
    await clockUntil(clock, () => relations.book.trades()[0]?.state === "agreed");
    const endedAt = o.endedMsBeforeTalk === undefined ? Date.now() : talks.current!.startedWall - o.endedMsBeforeTalk;
    const second = secondTrade(o, endedAt, talks.current!.startedWall);
    await relations.book.update("Theo", (r) => {
      const ended = r.trades.map((trade) => ({ ...trade, state: "done" as const, endedAt, ...o.ended }));
      const later = second === null ? [] : ended.map((trade) => ({ ...trade, id: `${trade.id}-later`, createdAt: trade.createdAt + 1, ...second }));
      return { ...r, trades: [...ended, ...later] };
    });
  }
  if (o.left === "offer") board.post(THEO_OFFER);
  // The order's step is held back in the model, so the order stands on the stack while the talk is read.
  const releaseStep = o.left === "order" ? action.hold() : undefined;
  if (o.left === "order") {
    chat.reply({ ...toAyla, say: "On it.", route: "act", request: "chop some oak logs" });
    await clock.settle(agent.handle(say("Theo", "Ayla, chop some oak logs")), 60_000);
  }
  talks.facts();
  lineEachWay(talks);
  const asked = goodbyeAsked(talks);
  releaseStep?.();
  return asked;
}

const AFTER_TRADE: readonly (readonly [string, AfterTrade, "none" | "plain" | "paid"])[] = [
  ["the trade with a bot ended during the talk", {}, "paid"],
  ["an offer of the partner waits", { left: "offer" }, "none"],
  ["she works on an order of the partner", { left: "order" }, "none"],
  ["the partner is a player", { theoIsBot: false }, "none"],
  ["there was no trade", { trade: false }, "none"],
  ["the trade ended before the talk", { endedMsBeforeTalk: 1 }, "none"],
  ["the trade ended as the talk began", { endedMsBeforeTalk: 0 }, "paid"],
  ["the trade that ended last is an older one", { laterTradeEndedBefore: true }, "paid"],
  ["the partner broke the trade and still owes", { ended: { state: "broken", brokenBy: "them", received: [] } }, "none"],
  ["I hold their payment for a trade that was cancelled", { ended: { state: "cancelled", received: [{ item: "iron_ingot", count: 5 }] } }, "none"],
  ["a declined proposal came after the done trade", { declinedAfter: true }, "none"],
  ["the trade was cancelled", { ended: { state: "cancelled" } }, "plain"],
  ["I broke the trade", { ended: { state: "broken", brokenBy: "me" } }, "plain"],
  ["the done trade was a gift of mine", { ended: { get: [] } }, "plain"],
  ["the done trade was a gift to me", { ended: { give: [] } }, "plain"],
  ["the partner still owes for an older trade", { olderDebt: true }, "plain"],
];

for (const [name, options, asked] of AFTER_TRADE) {
  test(`the goodbye the agent asks for is "${asked}" when ${name}`, onClock(async (clock, scope) => {
    assert.equal(await sayGoodbyeAfterTrade(clock, scope, options), asked);
  }));
}

/** A board partner that only listens: it holds no record, so the board just posts and answers its offers. */
const LISTENING: BoardPeer = { offerAccepted: async () => {}, offerDeclined: async () => {}, partnerEnded: async () => {}, receivedFor: () => null, cannotReach: async () => {}, waitsAt: async () => {}, onItsWay: async () => {}, ownChest: async () => null, leftInChest: async () => {}, askAnswered: async () => {} };

test("a haggle in words after a declined proposal is told no goodbye", onClock(async (clock, scope) => {
  const board = new TradeBoard();
  board.join("Theo", LISTENING);
  const { agent, chat } = agentFor(scope, tradingRuntime(), {}, talkOptions({ tradeBoard: board, otherAgents: others("Theo") }));
  const { relations, talks } = agent as unknown as { relations: AgentRelations; talks: ConversationController };
  chat.reply({ ...ACCEPT, say: "Theo, 5 bread for 5 iron?", trade: { ...ACCEPT.trade, action: "propose" } });
  await clock.settle(agent.handle(say("Theo", "Ayla, what do you offer?")), 60_000);
  await clockUntil(clock, () => relations.book.trades()[0]?.state === "proposed");
  board.decline(relations.book.trades()[0]!.id, "Theo", "declined");
  await clockUntil(clock, () => relations.book.trades()[0]?.state === "cancelled");
  assert.equal(relations.book.trades()[0]!.agreedAt, null, "no trade was made");
  talks.heard("Theo", "Ayla, five is too much for me", ["Ayla"], "chat");
  assert.equal(talks.facts()?.sayGoodbye, false, "after his no");
  talks.said(false, "Theo");
  talks.heard("Theo", "Ayla, would you take 3 iron?", ["Ayla"], "chat");
  assert.equal(talks.facts()?.sayGoodbye, false, "his counter in words is answered, not waved off");
}));

/**
 * A group talk of Ayla with Theo and Cleo: the trade with Theo is done, then Cleo opens something with her (`open`). Two
 * lines later, what her talk facts say, and what they say two lines after that of Cleo's is gone.
 */
async function goodbyeWithCleo(clock: FakeClock, scope: Scope, open: "offer" | "order"): Promise<{ readonly whileOpen: "none" | "plain" | "paid"; readonly afterIt: "none" | "plain" | "paid" }> {
  const board = new TradeBoard();
  const runtime = tradingRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [...runtime.snapshot.players, { username: "Cleo", position: at(3) }] };
  const { agent, chat, action } = agentFor(scope, runtime, {}, talkOptions({ tradeBoard: board, otherAgents: others("Theo", "Cleo") }));
  const { relations, talks } = agent as unknown as { relations: AgentRelations; talks: ConversationController };
  chat.reply(ACCEPT_THEO);
  await clock.settle(agent.handle(say("Theo", "Ayla, take the deal")), 60_000);
  await clockUntil(clock, () => relations.book.trades()[0]?.state === "agreed");
  await relations.book.update("Theo", (r) => ({ ...r, trades: r.trades.map((trade) => ({ ...trade, state: "done" as const, endedAt: Date.now() })) }));
  talks.heard("Cleo", "Ayla, I have 5 iron for your other bread", ["Ayla"], "chat");
  // The order's step is held back in the model, so the order stands on the stack while the talk is read.
  const releaseStep = open === "order" ? action.hold() : undefined;
  if (open === "offer") board.post({ ...THEO_OFFER, id: "Cleo-Ayla-1", proposer: "Cleo" });
  else {
    chat.reply({ ...toAyla, say: "On it.", route: "act", request: "chop some oak logs" });
    await clock.settle(agent.handle(say("Cleo", "Ayla, chop some oak logs")), 60_000);
  }
  talks.facts();
  talks.said(false, "Cleo");
  talks.heard("Cleo", "Ayla, so, deal?", ["Ayla"], "chat");
  const whileOpen = goodbyeAsked(talks);
  if (open === "offer") board.accept("Cleo-Ayla-1", "Ayla");
  releaseStep?.();
  const orders = agent as unknown as { openOrdersOf(name: string): number };
  await clockUntil(clock, () => relations.tradeOpenWith("Cleo") === null && orders.openOrdersOf("Cleo") === 0);
  talks.facts();
  talks.said(false, "Cleo");
  talks.heard("Cleo", "Ayla, bye then", ["Ayla"], "chat");
  return { whileOpen, afterIt: goodbyeAsked(talks) };
}

for (const open of ["offer", "order"] as const) {
  test(`a group: Theo's trade is done, no goodbye while Cleo's ${open} is open, then the plain one`, onClock(async (clock, scope) => {
    assert.deepEqual(await goodbyeWithCleo(clock, scope, open), { whileOpen: "none", afterIt: "plain" });
  }));
}
