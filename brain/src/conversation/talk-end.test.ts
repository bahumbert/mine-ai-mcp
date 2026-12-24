// A talk that is over stays over (spec 2026-12-23-talk-ends): a closed partner's next line opens no record until the window passes.
import assert from "node:assert/strict";
import test from "node:test";
import type { GistInput, GistPartner, OpeningDecision, OpeningInput } from "../mind.ts";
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
  ayla.said(false, null);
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
