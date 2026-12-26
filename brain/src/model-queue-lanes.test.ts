import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelUnavailable, type ChatModel, type ChatReply, type ChatTurn, type ModelLane } from "./chat-model.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { ModelQueue, type QueueSnapshot } from "./model-queue.ts";
import { controlledModel, listenerCounted, tick } from "./testing.ts";

// The bot chat cap and the take-back (spec 2026-12-23-chat-lane D1-D4): of the `slots`, at most `chatSlots` run bot chat
// at once (narration, another agent's line, conversation); work and goals (`shared`) run on any idle slot; a person's line
// is `urgent`, takes any idle slot, and with none takes one back from a work call that borrows or from a bot chat call.

const signal = new AbortController().signal;

const say = (content: string): ChatTurn[] => [{ role: "user", content }];

interface AskOptions {
  readonly urgent?: boolean;
  readonly keep?: boolean;
  readonly signal?: AbortSignal;
}

/** A call named `name` in `lane` at `priority`; `fake.entered` lists the names in the order they reached the model. */
function ask(model: ChatModel, name: string, lane: ModelLane, priority: number, options: AskOptions = {}): Promise<ChatReply> {
  return model.complete(say(name), options.signal ?? signal, { lane, priority, ...(options.urgent === true ? { urgent: true } : {}), ...(options.keep === true ? { keep: true } : {}) });
}

/** Goals, work and the order check: the shared lane at 4. */
const work = (model: ChatModel, name: string, options?: AskOptions): Promise<ChatReply> => ask(model, name, "shared", 4, options);
/** A work call that is never taken back (it decides a situation). */
const kept = (model: ChatModel, name: string): Promise<ChatReply> => work(model, name, { keep: true });
/** Narration or another bot's line: bot chat, held to the cap. */
const botChat = (model: ChatModel, name: string, options?: AskOptions): Promise<ChatReply> => ask(model, name, "chat", 1, options);
/** A person's line to the bot: urgent, priority 0. */
const person = (model: ChatModel, name: string, options?: AskOptions): Promise<ChatReply> => ask(model, name, "chat", 0, { ...options, urgent: true });

interface Lanes {
  readonly queue: ModelQueue;
  /** Agent ada's model. */
  readonly model: ChatModel;
  /** Agent bo's model, on the same server: the one a person speaks to. */
  readonly bo: ChatModel;
  readonly fake: ReturnType<typeof controlledModel>;
  readonly logs: string[];
}

function lanes(slots: number | null, chatSlots: number, options: { readonly file?: string; readonly ignoreAbort?: boolean } = {}): Lanes {
  const logs: string[] = [];
  const queue = new ModelQueue({ slots, chatSlots, file: options.file ?? null, log: (line) => logs.push(line) });
  const fake = controlledModel("fake", { ignoreAbort: options.ignoreAbort === true });
  return { queue, model: queue.track(fake.model, "ada"), bo: queue.track(fake.model, "bo"), fake, logs };
}

/** Where the queue writes its snapshot, in a folder of the test's own, and the snapshot as last written. */
function snapshotFile(): { file: string; read: (queue: ModelQueue) => QueueSnapshot } {
  const file = join(mkdtempSync(join(tmpdir(), "model-queue-lanes-")), "queue.json");
  return { file, read: (queue) => { queue.flush(); return JSON.parse(readFileSync(file, "utf8")) as QueueSnapshot; } };
}

test("two bot chat calls with no work: the second is held with two slots idle; a shared call and a person's line still enter", async () => {
  const { queue, model, fake } = lanes(3, 1);
  void botChat(model, "c1");
  void botChat(model, "c2");
  assert.equal(queue.inFlight(), 1, "the cap of one bot chat call holds the second");
  assert.equal(queue.waiting(), 1);
  void work(model, "w1");
  assert.deepEqual(fake.entered, ["c1", "w1"], "the shared lane is not held by the bot chat cap");
  void person(model, "p1");
  assert.deepEqual(fake.entered, ["c1", "w1", "p1"], "an urgent call takes an idle slot beside the running bot chat call");
  assert.equal(queue.inFlight(), 3);
  assert.equal(queue.waiting(), 1);
});

test("freeFor is false while a bot chat call runs or waits, true with two shared calls running and none; freeWithin times out while a bot chat call holds the lane", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, model } = lanes(3, 1);
  assert.equal(queue.freeFor("ada"), true, "nothing runs");
  void work(model, "w1");
  void work(model, "w2");
  assert.equal(queue.freeFor("ada"), true, "two shared calls run, no chat call: the bot chat lane is free");
  void botChat(model, "c1");
  assert.equal(queue.freeFor("ada"), false, "a bot chat call runs");
  assert.equal(await clock.settle(queue.freeWithin("ada", 50, signal), 50), false, "a bot chat call holds the lane until the time-out");
  void botChat(model, "c2");
  assert.equal(queue.waiting(), 1, "every slot is busy, so the second bot chat call waits");
});

test("freeWithin waits for a held bot chat call; aborting it resolves true with no call ending", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, model } = lanes(3, 1);
  void work(model, "w1");
  void work(model, "w2");
  void person(model, "p1");
  const abort = new AbortController();
  const held = botChat(model, "c1", { signal: abort.signal });
  assert.equal(queue.waiting(), 1, "every slot is busy, so the bot chat call is held");
  let result: boolean | undefined;
  const waited = queue.freeWithin("ada", 5_000, signal).then((value) => { result = value; });
  await tick();
  assert.equal(result, undefined, "freeWithin waits while the held call is there");
  abort.abort(new Error("stopped"));
  await assert.rejects(held, /stopped/u);
  await waited;
  assert.equal(result, true, "the held call left the queue, so the lane is free");
  assert.equal(queue.inFlight(), 3, "no call ended: the three running calls still run");
});

test("with no chat cap (one slot, chatSlots 0, or slots unknown) a bot chat call takes any idle slot as before", async () => {
  const oneSlot = lanes(1, 0);
  void botChat(oneSlot.model, "c1");
  void botChat(oneSlot.model, "c2");
  assert.equal(oneSlot.queue.waiting(), 1, "one slot: the second waits for it, as today");

  const threeSlots = lanes(3, 0);
  void botChat(threeSlots.model, "c1");
  void botChat(threeSlots.model, "c2");
  void botChat(threeSlots.model, "c3");
  assert.equal(threeSlots.queue.waiting(), 0, "chatSlots 0: no cap, the three slots run bot chat");
  assert.equal(threeSlots.queue.freeFor("ada"), false, "freeFor reads the shared lane again: no slot is idle");

  const unknown = lanes(null, 0);
  for (const name of ["c1", "c2", "c3", "c4"]) void botChat(unknown.model, name);
  assert.equal(unknown.queue.waiting(), 0, "slots unknown: nothing is held");
  assert.equal(unknown.queue.inFlight(), 4);
});

/** At a freed slot: of two held calls, `goes` runs first though `asked` asked before it. */
const GRANT_ORDER: readonly { readonly rule: string; readonly asked: (model: ChatModel) => Promise<ChatReply>; readonly then: (model: ChatModel) => Promise<ChatReply>; readonly goes: string }[] = [
  { rule: "a bot chat call before a work call", asked: (model) => work(model, "w4"), then: (model) => botChat(model, "c1"), goes: "c1" },
  { rule: "a person's line to the bot (0) before one to everyone (1)", asked: (model) => ask(model, "everyone", "chat", 1, { urgent: true }), then: (model) => person(model, "addressed"), goes: "addressed" },
  { rule: "a person's line to everyone before narration of the same priority", asked: (model) => botChat(model, "narration"), then: (model) => ask(model, "everyone", "chat", 1, { urgent: true }), goes: "everyone" },
];

test("work takes all three slots while no bot talks, and a freed slot goes to the best held call", async () => {
  for (const row of GRANT_ORDER) {
    const { queue, model, fake } = lanes(3, 1);
    for (const name of ["k1", "k2", "k3"]) void kept(model, name);
    assert.deepEqual(fake.entered, ["k1", "k2", "k3"], row.rule);
    void row.asked(model);
    void row.then(model);
    assert.equal(queue.waiting(), 2, row.rule);
    fake.settle(0);
    await tick();
    assert.equal(fake.entered.at(-1), row.goes, row.rule);
    assert.equal(queue.waiting(), 1, row.rule);
  }
});

test("a running call that may be taken back still ends at its caller's abort, and its own failure is not asked again", async () => {
  const { queue, model, fake } = lanes(3, 1);
  const body = listenerCounted();
  const ended: string[] = [];
  void work(model, "w1", { signal: body.abort.signal }).catch((error: Error) => ended.push(error.message));
  void work(model, "w2").catch((error: Error) => ended.push(error.message));
  body.abort.abort(new Error("night question"));
  await tick();
  fake.settle(1, new ModelUnavailable("model away"));
  await tick();
  assert.deepEqual(ended, ["night question", "model away"]);
  assert.equal(fake.calls(), 2);
  assert.equal(queue.inFlight(), 0);
  assert.equal(body.listeners(), 0);
});

test("with two bot chat slots, a person's line takes back the latest started bot chat call", async () => {
  const { model, fake } = lanes(3, 2);
  void work(model, "w1");
  void botChat(model, "c1");
  void botChat(model, "c2");
  void person(model, "p");
  await tick();
  assert.deepEqual(fake.entered, ["w1", "c1", "c2", "p"]);
  fake.settle(3);
  await tick();
  assert.equal(fake.entered.at(-1), "c2");
});

test("a person's line takes back the latest started work call, which runs again afterwards: its caller gets that answer once, with the time lost in waitMs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const snapshot = snapshotFile();
  const { queue, model, bo, fake, logs } = lanes(3, 1, { file: snapshot.file });
  void work(model, "w1");
  void work(model, "w2");
  let answers = 0;
  const w3 = work(model, "w3").finally(() => { answers += 1; });
  await clock.advance(700);
  const line = person(bo, "p");
  await clock.advance(0);
  assert.deepEqual(fake.entered, ["w1", "w2", "w3", "p"]);
  assert.equal(queue.waiting(), 1, "w3 is back in line");
  assert.equal(queue.inFlight(), 3);
  assert.deepEqual(logs, ["model slot taken back from ada for bo's line"]);
  await clock.advance(800);
  assert.equal(answers, 0);
  fake.settle(3);
  assert.equal((await line).waitMs, 0, "the person's line ran as soon as w3 let go");
  await clock.advance(0);
  assert.deepEqual(fake.entered, ["w1", "w2", "w3", "p", "w3"], "the same turns are asked again");
  assert.equal(answers, 0, "nothing is answered before the second attempt is");
  fake.settle(4);
  assert.equal((await w3).waitMs, 1500);
  assert.equal(answers, 1);
  assert.equal(queue.inFlight(), 2);
  assert.equal(snapshot.read(queue).takenBack, 1);
});

test("two persons at once with every slot busy: one call is taken back, and the second line waits for the first free slot, ahead of the call taken back", async () => {
  for (const second of ["before the call taken back let go", "after it"] as const) {
    const { queue, model, bo, fake, logs } = lanes(3, 1);
    for (const name of ["w1", "w2", "w3"]) void work(model, name);
    void person(model, "p1");
    if (second === "before the call taken back let go") void person(bo, "p2");
    await tick();
    if (second === "after it") void person(bo, "p2");
    await tick();
    assert.deepEqual(fake.entered, ["w1", "w2", "w3", "p1"], second);
    assert.equal(queue.waiting(), 2, second);
    fake.settle(0);
    await tick();
    assert.equal(fake.entered.at(-1), "p2", second);
    fake.settle(1);
    await tick();
    assert.equal(fake.entered.at(-1), "w3", second);
    assert.equal(logs.length, 1, second);
  }
});

test("a line of three rounds takes a different work call each time: none is taken back twice, and every answer reaches its caller", async () => {
  const snapshot = snapshotFile();
  const { queue, model, bo, fake } = lanes(3, 1, { file: snapshot.file });
  const calls = ["w1", "w2", "w3"].map((name) => work(model, name));
  for (const round of ["p1", "p2", "p3"]) {
    const reply = person(bo, round);
    await tick();
    assert.equal(fake.entered.at(-1), round);
    fake.settle(fake.calls() - 1);
    await reply;
    await tick();
  }
  assert.deepEqual(fake.entered, ["w1", "w2", "w3", "p1", "w3", "p2", "w2", "p3", "w1"]);
  for (const retried of [4, 6, 8]) fake.settle(retried);
  await Promise.all(calls);
  assert.equal(snapshot.read(queue).takenBack, 3);
  assert.equal(queue.inFlight(), 0);
  assert.equal(queue.waiting(), 0);
});

test("a call taken back keeps its place in line: it runs before a call asked after it, though that one was held first", async () => {
  const { queue, model, fake } = lanes(3, 1);
  void kept(model, "k1");
  void kept(model, "k2");
  void work(model, "w");
  void work(model, "x");
  void person(model, "p");
  await tick();
  assert.deepEqual(fake.entered, ["k1", "k2", "w", "p"]);
  assert.equal(queue.waiting(), 2);
  fake.settle(3);
  await tick();
  assert.equal(fake.entered.at(-1), "w");
});

test("a call never to be taken back is passed over for an earlier one; with only such calls running the line waits", async () => {
  const one = lanes(3, 1);
  void work(one.model, "w1");
  void work(one.model, "w2");
  void kept(one.model, "k3");
  void person(one.model, "p");
  await tick();
  assert.deepEqual(one.fake.entered, ["w1", "w2", "k3", "p"]);
  one.fake.settle(3);
  await tick();
  assert.equal(one.fake.entered.at(-1), "w2", "the latest started call that may be taken back");

  const none = lanes(3, 1);
  for (const name of ["k1", "k2", "k3"]) void kept(none.model, name);
  void person(none.model, "p");
  await tick();
  assert.equal(none.queue.waiting(), 1);
  assert.equal(none.fake.calls(), 3);
  assert.deepEqual(none.logs, []);
  none.fake.settle(0);
  await tick();
  assert.equal(none.fake.entered.at(-1), "p");
});

test("a person's line never takes back another person's: a fourth waits for a slot", async () => {
  const { queue, model, fake, logs } = lanes(3, 1);
  for (const name of ["p1", "p2", "p3", "p4"]) void person(model, name);
  await tick();
  assert.equal(queue.waiting(), 1);
  assert.equal(fake.calls(), 3);
  assert.deepEqual(logs, []);
  fake.settle(0);
  await tick();
  assert.equal(fake.entered.at(-1), "p4");
});

test("a caller that cancels a call being taken back, or back in line, gets its own reason and the time held; the call never runs again and nothing is left behind", async () => {
  for (const [moment, held] of [["being taken back", 0], ["back in line", 1_000]] as const) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { queue, model, fake } = lanes(3, 1);
    const others = [kept(model, "k1"), kept(model, "k2")];
    const body = listenerCounted();
    const cancelled = work(model, "w", { signal: body.abort.signal });
    await clock.advance(700);
    const line = person(model, "p");
    if (moment === "back in line") {
      await clock.advance(300);
      assert.equal(queue.waiting(), 1, moment);
    }
    const reason = new Error("body cancel");
    body.abort.abort(reason);
    const error = await cancelled.then(() => assert.fail(`${moment}: a cancelled call must reject`), (rejection: Error & { waitMs?: number }) => rejection);
    assert.equal(Object.getPrototypeOf(error), reason, moment);
    assert.equal(error.waitMs, held, moment);
    await clock.advance(0);
    assert.deepEqual(fake.entered, ["k1", "k2", "w", "p"], moment);
    for (const index of [0, 1, 3]) fake.settle(index);
    await Promise.all([...others, line]);
    await clock.advance(0);
    assert.equal(fake.calls(), 4, moment);
    assert.equal(queue.waiting(), 0, moment);
    assert.equal(queue.inFlight(), 0, moment);
    assert.equal(body.listeners(), 0, moment);
    assert.equal(clock.pendingGlobalTimers(), 0, moment);
  }
});

test("a person's line cancelled before the slot it took back is free: the call taken back runs again and no slot is lost", async () => {
  const { queue, model, bo, fake } = lanes(3, 1);
  const calls = ["w1", "w2", "w3"].map((name) => work(model, name));
  const gone = new AbortController();
  const line = person(bo, "p", { signal: gone.signal });
  gone.abort(new Error("left"));
  await assert.rejects(line, /left/u);
  await tick();
  assert.deepEqual(fake.entered, ["w1", "w2", "w3", "w3"]);
  assert.equal(queue.inFlight(), 3);
  assert.equal(queue.waiting(), 0);
  for (const index of [0, 1, 3]) fake.settle(index);
  await Promise.all(calls);
  assert.equal(queue.inFlight(), 0);
});

test("a second attempt that fails reaches its caller once, with the time lost", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, model, fake } = lanes(3, 1);
  void kept(model, "k1");
  void kept(model, "k2");
  const w = work(model, "w");
  const failed = w.then(() => assert.fail("the call must reject"), (rejection: Error & { waitMs?: number }) => rejection);
  await clock.advance(700);
  const line = person(model, "p");
  await clock.advance(800);
  fake.settle(3);
  await line;
  await clock.advance(0);
  fake.settle(4, new ModelUnavailable("[LLM_UNAVAILABLE] fake: the model server did not answer"));
  const error = await failed;
  assert.ok(error instanceof ModelUnavailable);
  assert.equal(error.waitMs, 1_500);
  await clock.advance(0);
  assert.equal(fake.calls(), 5, "no third attempt");
  assert.equal(queue.inFlight(), 2);
});

test("a model server that never answers an abort: the call's answer is used, and the person's line runs after it", async () => {
  const { queue, model, fake, logs } = lanes(3, 1, { ignoreAbort: true });
  void work(model, "w1");
  void work(model, "w2");
  const w3 = work(model, "w3");
  void person(model, "p");
  await tick();
  assert.equal(fake.calls(), 3, "the line waits while the call goes on");
  assert.equal(queue.waiting(), 1);
  assert.equal(logs.length, 1);
  fake.settle(2);
  assert.equal((await w3).waitMs, 0);
  await tick();
  assert.deepEqual(fake.entered, ["w1", "w2", "w3", "p"], "answered, so not asked again");
});

test("two slots: a line takes back the work call that borrowed the chat slot; with chatSlots 0 nothing is taken back", async () => {
  const two = lanes(2, 1);
  void work(two.model, "w1");
  void work(two.model, "w2");
  void person(two.model, "p");
  await tick();
  assert.deepEqual(two.fake.entered, ["w1", "w2", "p"]);

  const none = lanes(2, 0);
  void botChat(none.model, "c1");
  void work(none.model, "w2");
  void person(none.model, "p");
  await tick();
  assert.deepEqual(none.fake.entered, ["c1", "w2"]);
  assert.equal(none.queue.waiting(), 1);
  assert.deepEqual(none.logs, []);
});

test("free and whenFree mean a slot is idle, the chat slot included", async () => {
  const { queue, model, fake } = lanes(3, 1);
  void work(model, "w1");
  void work(model, "w2");
  assert.equal(queue.free(), true, "work may borrow the third slot, so the next bot may start");
  void work(model, "w3");
  assert.equal(queue.free(), false);
  let freed = false;
  const waited = queue.whenFree(signal).then(() => { freed = true; });
  await tick();
  assert.equal(freed, false);
  fake.settle(0);
  await waited;
  assert.equal(queue.free(), true);
});

test("with work in its own two slots only, a person's line takes back the bot chat call, which never looks finished to a skippable call waiting for the bot chat lane", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { queue, model, fake } = lanes(3, 1);
  void work(model, "w1");
  void work(model, "w2");
  const chat = botChat(model, "c1");
  let result: boolean | undefined;
  const waited = queue.freeWithin("ada", 5_000, signal).then((value) => { result = value; });
  const line = person(model, "p");
  await clock.advance(0);
  assert.deepEqual(fake.entered, ["w1", "w2", "c1", "p"]);
  assert.equal(queue.waiting(), 1, "c1 is back in line");
  assert.equal(result, undefined, "c1 is only back in line: the lane is not free");
  fake.settle(3);
  await line;
  await clock.advance(0);
  assert.equal(fake.entered.at(-1), "c1");
  fake.settle(4);
  await chat;
  await waited;
  assert.equal(result, true);
});

test("at a release, a bot chat call over the cap stays held and runs when the cap has room", async () => {
  const { queue, model, fake } = lanes(3, 1);
  void botChat(model, "c1");
  void work(model, "w1");
  void work(model, "w2");
  void botChat(model, "c2");
  void work(model, "w3");
  fake.settle(1);
  await tick();
  assert.deepEqual(fake.entered, ["c1", "w1", "w2", "w3"], "c2 is over the bot chat cap, so it is passed over");
  assert.equal(queue.waiting(), 1);
  fake.settle(0);
  await tick();
  assert.equal(fake.entered.at(-1), "c2");
});

test("chatSlots refused: not below slots, not without known slots, not negative, not fractional", () => {
  assert.throws(() => new ModelQueue({ slots: 1, chatSlots: 1, file: null }), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => new ModelQueue({ slots: null, chatSlots: 1, file: null }), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => new ModelQueue({ slots: 3, chatSlots: -1, file: null }), /\[BAD_CHAT_SLOTS\]/u);
  assert.throws(() => new ModelQueue({ slots: 3, chatSlots: 1.5, file: null }), /\[BAD_CHAT_SLOTS\]/u);
  assert.doesNotThrow(() => new ModelQueue({ slots: null, chatSlots: 0, file: null }));
  assert.doesNotThrow(() => new ModelQueue({ slots: 3, file: null }), "absent means 0");
});

test("the snapshot holds chatSlots, chatInFlight, chatWaiting and takenBack", async () => {
  const snapshot = snapshotFile();
  const { queue, model } = lanes(2, 1, { file: snapshot.file });
  void work(model, "w1");
  void botChat(model, "c1");
  void botChat(model, "c2");
  await tick();
  const written = snapshot.read(queue);
  assert.equal(written.slots, 2);
  assert.equal(written.chatSlots, 1);
  assert.equal(written.chatInFlight, 1);
  assert.equal(written.chatWaiting, 1);
  assert.equal(written.inFlight, 2);
  assert.equal(written.waiting, 1);
  assert.equal(written.takenBack, 0);
});
