import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { observeMobAge } from "../../../src/world/mob-age.ts";
import type { FakeServerOptions } from "../../../src/test-support/fake-bot/fake-server.ts";
import { ZERO_ARENA, arenaFrame } from "../arena/frame.ts";
import { fakeContractSubject, serverContractSubject } from "./subject.ts";

const chatMessagesOf = createRequire(import.meta.url)("prismarine-chat") as (registry: unknown) => { fromNotch(notch: unknown): { toString(): string } };

function subjectOn(server: FakeServerOptions = {}) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server });
  const subject = fakeContractSubject(harness, arenaFrame(ZERO_ARENA));
  return { harness, subject };
}

test("serverTicks resolves true once the age moved by the ticks asked since the call", async () => {
  const { harness, subject } = subjectOn({ startAge: 1_000 });
  using _installed = harness.clock.install();
  const age = harness.bot.time.age;
  assert.equal(await subject.serverTicks(40, 5_000), true);
  assert.ok(harness.bot.time.age - age >= 40, `age moved ${harness.bot.time.age - age}`);
});

test("serverTicks counts from the call, not from the server's start", async () => {
  const { harness, subject } = subjectOn({ startAge: 1_000 });
  using _installed = harness.clock.install();
  await subject.wait(2_500);
  const calledAt = subject.now();
  const age = harness.bot.time.age;
  assert.equal(await subject.serverTicks(40, 5_000), true);
  assert.ok(harness.bot.time.age - age >= 40, "the packets before the call do not count");
  assert.ok(subject.now() - calledAt >= 1_000, "40 ticks at 20 a packet need at least two packets after the call");
});

test("serverTicks gives up at the wall bound on a frozen server, whatever the ticks asked", async () => {
  const { harness, subject } = subjectOn();
  using _installed = harness.clock.install();
  await subject.wait(1_500);
  harness.server.stop();
  const calledAt = subject.now();
  assert.equal(await subject.serverTicks(20, 2_000), false);
  const waited = subject.now() - calledAt;
  assert.ok(waited >= 2_000 && waited < 2_100, `waited ${waited} ms for a 2000 ms bound`);
});

test("serverTicks on a server behind its schedule is bound by the stall: 5 ticks a second move the age every 4 s, which a 3 s stall bound does not hold and a 10 s one does", async () => {
  const { harness, subject } = subjectOn({ ticksPerSecond: 5 });
  using _installed = harness.clock.install();
  assert.equal(await subject.serverTicks(40, 3_000), false);
  assert.equal(await subject.serverTicks(40, 10_000), true);
});

test("serverTicks keeps waiting while the age keeps moving: 100 ticks at 8 a second take 12.5 s, past a 3 s stall bound", async () => {
  const { harness, subject } = subjectOn({ ticksPerSecond: 8 });
  using _installed = harness.clock.install();
  const calledAt = subject.now();
  assert.equal(await subject.serverTicks(100, 3_000), true);
  assert.ok(subject.now() - calledAt > 10_000, `${subject.now() - calledAt} ms`);
});

test("serverTicks counts its waits as well as the clock: a clock that stops with a frozen server still ends it", async () => {
  const { harness, subject } = subjectOn();
  using _installed = harness.clock.install();
  await subject.wait(1_500);
  harness.server.stop();
  const frozen = fakeContractSubject({ ...harness, clock: { ...harness.clock, now: () => 0 } }, arenaFrame(ZERO_ARENA));
  assert.equal(await frozen.serverTicks(20, 2_000), false);
});

test("serverTicks before the first time packet counts from the first age the client holds", async () => {
  const { harness, subject } = subjectOn({ timePacketYet: false });
  using _installed = harness.clock.install();
  assert.equal(harness.bot.time.age, null);
  assert.equal(await subject.serverTicks(40, 5_000), true);
});

test("serverTicks of zero ticks resolves true at once", async () => {
  const { harness, subject } = subjectOn();
  using _installed = harness.clock.install();
  const calledAt = subject.now();
  assert.equal(await subject.serverTicks(0, 1_000), true);
  assert.equal(subject.now(), calledAt);
});

test("summonItem, summonMob and launchFireball on the fake resolve with the entity once the server answered, whatever its lag or a stall of 1 s; clearFireballs once the client lost the ball", async () => {
  const lagged = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), lagMs: 450 });
  const stalled = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  for (const harness of [lagged, stalled]) {
    using _installed = harness.clock.install();
    if (harness === stalled) {
      harness.server.stop();
      harness.clock.after(1_000, () => harness.server.resume());
    }
    const subject = fakeContractSubject(harness, arenaFrame(ZERO_ARENA));
    const at = subject.world([0.5, -60, 0.5]);
    const item = await subject.summonItem({ name: "cobblestone", count: 1 }, at, 0);
    const mob = await subject.summonMob("zombie", at);
    assert.equal(harness.bot.entities[item.id], item);
    assert.equal(harness.bot.entities[mob.id], mob);
    const ball = await subject.launchFireball(at.offset(4, 0.9, 0), new Vec3(-0.2, 0, 0));
    assert.equal(harness.bot.entities[ball.id], ball, "launchFireball returned before the client had the ball");
    await subject.clearFireballs();
    assert.equal(harness.bot.entities[ball.id], undefined, "clearFireballs returned before the client lost the ball");
  }
});

test("summonMob preserves a requested baby age in the observed metadata on the fake", async () => {
  const { harness, subject } = subjectOn();
  using _installed = harness.clock.install();
  const mob = await subject.summonMob("chicken", subject.world([1.5, -60, 0.5]), undefined, { age: "baby" });
  assert.equal(observeMobAge(harness.bot, mob), "baby");
});

for (const ticksPerSecond of [20, 10]) {
  test(`invalid baby summons leave the fake usable at ${ticksPerSecond} tps`, async () => {
    const { harness, subject } = subjectOn({ ticksPerSecond });
    using _installed = harness.clock.install();
    const at = subject.world([1.5, -60, 0.5]);
    for (const [name, nbt] of [["chicken", "{}"], ["armor_stand", undefined], ["zombie", undefined]] as const) {
      await assert.rejects(subject.summonMob(name, at, nbt, { age: "baby" }), /summonMob:/);
      const cow = await subject.summonMob("cow", at);
      assert.equal(harness.bot.entities[cow.id], cow);
      await subject.removeMob(cow);
    }
  });
}

test("summonMob sends the baby age on the real subject and returns the observed baby", async () => {
  const sent: string[] = [];
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), overrides: { chat: (message: string) => void sent.push(message) } });
  using _installed = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA));
  const at = subject.world([1.5, -60, 0.5]);
  const pending = subject.summonMob("chicken", at, undefined, { age: "baby" });
  assert.deepEqual(sent, ["/summon chicken 1.5 -60 0.5 {Age:-24000}"]);
  const index = harness.bot.registry.entitiesByName.chicken!.metadataKeys!.indexOf("baby");
  harness.entities.spawn({ name: "chicken", position: at, metadata: { [index]: true } });
  assert.equal(observeMobAge(harness.bot, await pending), "baby");
});

test("removeMob on the real subject targets the mob by UUID even when it may move", async () => {
  const sent: string[] = [];
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), overrides: { chat: (message: string) => void sent.push(message) } });
  using _installed = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA));
  const mob = harness.entities.spawn({ name: "cow", position: subject.world([1.5, -60, 0.5]),
    uuid: "fb02b254-b343-46d3-a69c-331bf75ad7c5" });
  const pending = subject.removeMob(mob);
  assert.deepEqual(sent, [`/kill ${mob.uuid}`]);
  harness.entities.remove(mob.id);
  await pending;
});

test("removeMob releases its observer if sending the command fails", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }),
    overrides: { chat: () => { throw new Error("transport closed"); } } });
  using _installed = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA));
  const mob = harness.entities.spawn({ name: "cow", position: subject.world([1.5, -60, 0.5]) });
  const listeners = harness.bot.listenerCount("entityGone");
  const timers = harness.clock.pendingGlobalTimers();
  await assert.rejects(subject.removeMob(mob), /transport closed/);
  assert.equal(harness.bot.listenerCount("entityGone"), listeners);
  assert.equal(harness.clock.pendingGlobalTimers(), timers);
});

test("mobTakesItem on the fake waits for the server answer and reports the mob's pickup", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), lagMs: 450 });
  using _installed = harness.clock.install();
  const subject = fakeContractSubject(harness, arenaFrame(ZERO_ARENA));
  const at = subject.world([4.5, -60, 0.5]);
  const mob = await subject.summonMob("piglin", at);
  const item = await subject.summonItem({ name: "gold_ingot", count: 2 }, at, 0);
  let collector = -1;
  harness.bot.on("playerCollect", (entity) => { collector = entity.id; });
  const start = subject.now();
  await subject.mobTakesItem(mob, item, 1);
  assert.ok(subject.now() - start >= 450);
  assert.equal(collector, mob.id);
  assert.equal(item.getDroppedItem()?.count, 1);
});

test("setBlock and hurtBot on the fake resolve once the client has the change, at a 450 ms answer lag", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), lagMs: 450 });
  using _installed = harness.clock.install();
  const subject = fakeContractSubject(harness, arenaFrame(ZERO_ARENA));
  const cell = subject.world([2, -60, 2]);
  await subject.setBlock(cell, "gold_block");
  assert.equal(harness.bot.blockAt(cell)?.name, "gold_block", "setBlock returned before the client had the block");
  let hurt = false;
  harness.bot.on("entityHurt", (entity) => void (entity === harness.bot.entity && (hurt = true)));
  await subject.hurtBot(1, null);
  assert.ok(hurt, "hurtBot returned before the client heard the hurt");
});

test("killBot on the fake resolves once the client heard the bot die, at a 450 ms answer lag", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), lagMs: 450 });
  using _installed = harness.clock.install();
  const subject = fakeContractSubject(harness, arenaFrame(ZERO_ARENA));
  let died = false;
  harness.bot.on("death", () => void (died = true));
  await subject.killBot();
  assert.ok(died, "killBot returned before the client heard the death");
});

test("killBot on a real server sends `/kill` with the bot's name and resolves on the `death` event; it rejects at the wall bound when the server never kills", async () => {
  const sent: string[] = [];
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), overrides: { chat: (message: string) => void sent.push(message) } });
  using _installed = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA));
  const killed = subject.killBot();
  assert.deepEqual(sent, [`/kill ${harness.bot.username}`]);
  harness.bot.emit("death");
  await killed;
  const never = subject.killBot();
  const refused = assert.rejects(never, /\/kill: not heard after 3000 ms \(is the bot op\?\)/);
  await harness.clock.advance(3_100);
  await refused;
});

test("a server call on the fake rejects, saying the server did not answer, when the server stays stopped past the wall bound", async () => {
  const { harness, subject } = subjectOn();
  using _installed = harness.clock.install();
  harness.server.stop();
  await assert.rejects(subject.summonItem({ name: "cobblestone", count: 1 }, subject.world([0.5, -60, 0.5]), 0), /summonItem: the fake server had not answered after 3000 ms/);
});

test("serverGameTime on the fake leaves the clock to the caller: two calls 50 ms of the caller's wait apart read 1 tick apart", async () => {
  const { harness, subject } = subjectOn({ startAge: 1_000 });
  using _installed = harness.clock.install();
  const calledAt = subject.now();
  const before = subject.serverGameTime();
  assert.equal(subject.now(), calledAt, "the call itself moves no time");
  await subject.wait(50);
  const after = subject.serverGameTime();
  await subject.wait(50);
  assert.equal((await after) - (await before), 1);
  assert.ok((await after) > harness.bot.time.age!, `the client's age ${harness.bot.time.age} is the older reading`);
});

/** A chat line as the 1.21.4 server sends a `tellraw` text with a resolved `nbt` part (an NBT compound with an `extra` list), heard as `chat.js:141` files it. */
function hear(harness: ReturnType<typeof createFakeBot>, text: string, extra: string): void {
  const part = { text: { type: "string", value: extra } };
  const notch = { type: "compound", name: "", value: { text: { type: "string", value: text }, extra: { type: "list", value: { type: "compound", value: [part] } } } };
  const message = chatMessagesOf(harness.bot.registry).fromNotch(notch);
  harness.bot.emit("messagestr", message.toString(), "system", message as never);
}

/**
 * A real-server subject whose `chat` records what it sends. `answers` are the counts the server tells back: the n-th `tellraw` is
 * answered 80 ms later with the line "<prefix><n-th count>" (a server with `sendCommandFeedback false` answers a `tellraw` and nothing else).
 */
function chatAnswering(answers: { prefix: string; counts: readonly number[] }) {
  const sent: string[] = [];
  let tellraws = 0;
  const harness = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }),
    overrides: {
      chat(message: string) {
        sent.push(message);
        if (!message.startsWith("/tellraw")) return;
        const count = answers.counts[tellraws++]!;
        setTimeout(() => hear(harness, answers.prefix, String(count)), 80);
      },
    },
  });
  return { harness, sent, subject: serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA)) };
}

const ANSWER = { prefix: "contract-gametime ", counts: [24_012, 24_013] };

test("serverGameTime on a real server stores `time query gametime` under the bot's own key, tells it back with tellraw and reads the count", async () => {
  const { harness, sent, subject } = chatAnswering(ANSWER);
  using _installed = harness.clock.install();
  const listening = harness.bot.listenerCount("messagestr");
  const answered = subject.serverGameTime();
  const key = `gametime_${harness.bot.username}`;
  assert.deepEqual(sent, [
    `/execute store result storage mine_ai:contract ${key} int 1 run time query gametime`,
    `/tellraw @s {"text":"contract-gametime ","extra":[{"nbt":"${key}","storage":"mine_ai:contract"}]}`,
  ], "both commands are sent before the call returns");
  await harness.clock.advance(200);
  await answered;
  assert.equal(harness.bot.listenerCount("messagestr"), listening, "the listener is gone with the last answer");
});

test("serverGameTime on a real server gives each of two questions in flight the answer to its own, in the order asked", async () => {
  const { harness, subject } = chatAnswering(ANSWER);
  using _installed = harness.clock.install();
  const listening = harness.bot.listenerCount("messagestr");
  const first = subject.serverGameTime();
  await harness.clock.advance(50);
  const second = subject.serverGameTime();
  await harness.clock.advance(200);
  assert.deepEqual([await first, await second], [24_012, 24_013]);
  assert.equal(harness.bot.listenerCount("messagestr"), listening, "the listener is gone with the last answer");
});

test("serverGameTime on a real server ignores other chat lines and rejects at the wall bound when the answer never comes", async () => {
  const { harness, subject } = chatAnswering({ prefix: "Set the time to ", counts: [6_000] });
  using _installed = harness.clock.install();
  const listening = harness.bot.listenerCount("messagestr");
  const answered = assert.rejects(subject.serverGameTime(), /gametime: no answer after 3000 ms/);
  await harness.clock.advance(3_100);
  await answered;
  assert.equal(harness.bot.listenerCount("messagestr"), listening);
});

test("blockIs arms before sending, stores success, and correlates concurrent true/false replies", async () => {
  const sent: string[] = [];
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), overrides: {
    chat: (message: string) => { sent.push(message); assert.ok(harness.bot.listenerCount("messagestr") > 0); },
  } });
  using _timers = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame({ x: 1024, z: 1536 }));
  const baseline = harness.bot.listenerCount("messagestr");
  const timers = harness.clock.pendingGlobalTimers();
  const cell = subject.world([0, -60, 0]);
  const first = subject.blockIs(cell, "air");
  const second = subject.blockIs(cell, "fire");
  const replies = sent.filter(line => line.startsWith("/tellraw")).map(line => JSON.parse(line.slice("/tellraw @s ".length)));
  assert.equal(replies.length, 2);
  assert.notEqual(replies[0].text, replies[1].text);
  for (const [index, block] of ["air", "fire"].entries()) {
    const key = replies[index].extra[0].nbt;
    assert.ok(key.includes(harness.bot.username));
    assert.equal(sent[index * 2], `/execute store success storage mine_ai:contract ${key} int 1 run execute if block 1024 -60 1536 ${block}`);
  }
  hear(harness, "unrelated ", "1");
  hear(harness, replies[0].text, "2");
  hear(harness, replies[1].text, "0");
  assert.equal(await second, false);
  hear(harness, replies[0].text, "1");
  assert.equal(await first, true);
  assert.equal(harness.bot.listenerCount("messagestr"), baseline);
  assert.equal(harness.clock.pendingGlobalTimers(), timers);
  await harness.clock.advance(3_100);
  assert.equal(harness.bot.listenerCount("messagestr"), baseline);
});

test("blockIs cleans missing replies and ignores their late answers during the next query", async () => {
  const sent: string[] = [];
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), overrides: { chat: (message: string) => void sent.push(message) } });
  using _timers = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA));
  const baseline = harness.bot.listenerCount("messagestr");
  const timers = harness.clock.pendingGlobalTimers();
  const cell = subject.world([0, -60, 0]);
  const missing = assert.rejects(subject.blockIs(cell, "air"), /block query: no answer after 3000 ms/);
  await harness.clock.advance(3_000);
  await missing;
  assert.equal(harness.bot.listenerCount("messagestr"), baseline);
  assert.equal(harness.clock.pendingGlobalTimers(), timers);
  const next = subject.blockIs(cell, "fire");
  const replies = sent.filter(line => line.startsWith("/tellraw")).map(line => JSON.parse(line.slice("/tellraw @s ".length)));
  hear(harness, replies[0].text, "1");
  assert.equal(harness.bot.listenerCount("messagestr"), baseline + 1);
  hear(harness, replies[1].text, "0");
  assert.equal(await next, false);
  assert.equal(harness.clock.pendingGlobalTimers(), timers);
  await harness.clock.advance(3_100);
  assert.equal(harness.bot.listenerCount("messagestr"), baseline);
});

for (const ticksPerSecond of [20, 10]) test(`fake blockIs reads server world after its answer at ${ticksPerSecond} tps`, async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond }, lagMs: 450 });
  using _timers = harness.clock.install();
  const cell = new Vec3(0, -60, 0);
  harness.world.setCell(cell, "fire");
  // A planted faulty client prediction, not a claimed game answer: the server still holds fire.
  const bot = new Proxy(harness.bot, { get: (target, key) => key === "blockAt"
    ? (position: Vec3) => harness.world.blockAt(position.equals(cell) ? cell.offset(1, 0, 0) : position)
    : Reflect.get(target, key, target) });
  const subject = fakeContractSubject({ ...harness, bot }, arenaFrame(ZERO_ARENA));
  const started = subject.now();
  assert.equal(await subject.blockIs(cell, "air"), false, "client air is not the server answer");
  assert.ok(subject.now() - started >= 450);
  assert.equal(await subject.blockIs(cell, "fire"), true);
  harness.world.setCell(cell, "air");
  assert.equal(await subject.blockIs(cell, "air"), true);
  assert.equal(await subject.blockIs(cell, "fire"), false);
  harness.server.stop();
  await assert.rejects(subject.blockIs(cell, "air"), /blockIs: the fake server had not answered after 3000 ms/);
});

test("blockIs removes its listener and timer when sending throws, then a new query succeeds", async () => {
  let throws = true;
  let harness: ReturnType<typeof createFakeBot>;
  harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), overrides: { chat: (message: string) => {
    if (throws) throw new Error("transport failed");
    if (message.startsWith("/tellraw")) hear(harness, JSON.parse(message.slice("/tellraw @s ".length)).text, "1");
  } } });
  using _timers = harness.clock.install();
  const subject = serverContractSubject(harness.bot, arenaFrame(ZERO_ARENA));
  const baseline = harness.bot.listenerCount("messagestr");
  const timers = harness.clock.pendingGlobalTimers();
  await assert.rejects(subject.blockIs(new Vec3(0, -60, 0), "air"), /transport failed/);
  assert.equal(harness.bot.listenerCount("messagestr"), baseline);
  assert.equal(harness.clock.pendingGlobalTimers(), timers);
  throws = false;
  assert.equal(await subject.blockIs(new Vec3(0, -60, 0), "air"), true);
  await harness.clock.advance(3_100);
  assert.equal(harness.bot.listenerCount("messagestr"), baseline);
  assert.equal(harness.clock.pendingGlobalTimers(), timers);
});
