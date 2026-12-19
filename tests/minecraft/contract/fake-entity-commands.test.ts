// The fake's execute reads (`fake-command-execute.ts`): the `execute store` forms the animal checks send, answered one server tick after
// the send, read back through the real senders (`acknowledgedCommand`, `createMeasureReader`). Fixture-only convention, unverified: the
// one-tick answer and the reading of each form are the fake's own (the checks' contract, not a measured game answer).
import assert from "node:assert/strict";
import test from "node:test";
import { arenaFrame, ZERO_ARENA } from "../arena/frame.ts";
import { acknowledgedCommand } from "../drivers/server-commands.ts";
import { animalFixture, feedAnimal, summonAnimal } from "./checks/animal-feed-love.ts";
import { holdInHand } from "./checks/combat-scene.ts";
import { createMeasureReader, waitForCommandReply } from "./checks/combat-data-measure.ts";
import { heldShooter, heldWitnessCases } from "./checks/held-shooter.ts";
import { fakeHarnessFor } from "./fake-harness.ts";
import { fakeContractSubject } from "./subject.ts";

type Harness = ReturnType<typeof fakeHarnessFor>;

const RATES = [20, 10] as const;
const FRAME = arenaFrame(ZERO_ARENA);
/** A uuid no entity of a test has: a read of it is absent. */
const NO_ENTITY = "00000000-0000-4000-8000-00000000ffff";
/** The prefix a test's reply line starts with, so a stray line from another batch never passes for this one. */
const REPLY = "reply:";
/** The most clock a real sender may take to settle: past every stall bound (a stopped server's is 30 s of clock). */
const MAX_CLOCK_MS = 120_000;

/** A fake bot on the animal fixture (or the given one) at a server of `ticksPerSecond`, with its subject. */
function setUp(ticksPerSecond: number, fixture = animalFixture, frame = FRAME) {
  const harness = fakeHarnessFor(fixture, frame, { ticksPerSecond });
  return { harness, subject: fakeContractSubject(harness, frame) };
}

/**
 * Drive the fake clock until `promise` settles: the real senders wait on the fake server's world age, which moves only when the
 * clock does (T1, T2). The clock must be installed by the test.
 */
function settled<T>(harness: Harness, promise: Promise<T>): Promise<T> {
  return harness.clock.settle(promise, MAX_CLOCK_MS);
}

/** Advance the clock by `count` server ticks of a server at `ticksPerSecond`. */
async function ticks(harness: { clock: { advance(ms: number): Promise<void> } }, ticksPerSecond: number, count: number): Promise<void> {
  await harness.clock.advance((count * 1_000) / ticksPerSecond);
}

/**
 * Wait until the server's own game time reaches `tick`: each query is a server answer, one tick after it is sent. The bot's world
 * age moves in jumps of 20, so it cannot time a server-side removal (`afterServerTicks`) exactly.
 */
async function serverReaches(harness: Harness, subject: { serverGameTime(): Promise<number> }, tick: number): Promise<void> {
  for (let asked = 0; asked < 200; asked += 1) {
    if ((await settled(harness, subject.serverGameTime())) >= tick) return;
  }
  throw new Error(`the server did not reach game time ${tick} within 200 answers`);
}

for (const rate of RATES) {
  test(`feed preconditions read 1 only when the bot holds the food in reach at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const { bot } = subject;
    const near = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    const far = await settled(harness, summonAnimal(subject, "cow", subject.world([4.5, -60, 0.5])));
    const preconditions = (target: string, count: number) => `as ${target} at @s if entity @a[name=${bot.username},distance=..3,gamemode=survival] if items entity ${bot.username} weapon.mainhand minecraft:wheat[count=${count}]`;
    await settled(harness, holdInHand(subject, "wheat"));
    assert.equal(bot.heldItem?.count, 2, "two wheat held");
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], preconditions(near.uuid!, 2))), true, "bot in reach with two wheat");
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], preconditions(far.uuid!, 2))), false, "bot four blocks off");
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], preconditions(near.uuid!, 1))), false, "count is exact: one wheat asked, two held");
  });

  test(`feed preconditions read 0 with one wheat held and with an empty hand at ${rate} tps`, async () => {
    {
      const one = setUp(rate, { ...animalFixture, carried: { wheat: 1 } });
      using _one = one.harness.clock.install();
      const cow = await settled(one.harness, summonAnimal(one.subject, "cow", one.subject.world([2.5, -60, 0.5])));
      await settled(one.harness, holdInHand(one.subject, "wheat"));
      const query = (count: number) => `as ${cow.uuid} at @s if entity @a[name=${one.subject.bot.username},distance=..3,gamemode=survival] if items entity ${one.subject.bot.username} weapon.mainhand minecraft:wheat[count=${count}]`;
      assert.equal(await settled(one.harness, acknowledgedCommand({ bot: one.subject.bot }, [], query(1))), true, "one wheat held, one asked");
      assert.equal(await settled(one.harness, acknowledgedCommand({ bot: one.subject.bot }, [], query(2))), false, "one wheat held, two asked");
    }
    {
      const empty = setUp(rate, { ...animalFixture, carried: {} });
      using _empty = empty.harness.clock.install();
      const bare = await settled(empty.harness, summonAnimal(empty.subject, "cow", empty.subject.world([2.5, -60, 0.5])));
      assert.equal(empty.subject.bot.heldItem, null, "empty hand");
      assert.equal(await settled(empty.harness, acknowledgedCommand({ bot: empty.subject.bot }, [], `as ${bare.uuid} at @s if items entity ${empty.subject.bot.username} weapon.mainhand minecraft:wheat[count=1]`)), false, "empty hand");
    }
  });

  test(`tag then as-uuid if entity @s[tag] and the census at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const { bot } = subject;
    const tagged = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    const center = subject.world([0.5, -60, 0.5]);
    const census = `if entity @e[type=minecraft:cow,tag=!pair,x=${center.x},y=${center.y},z=${center.z},distance=..16]`;
    bot.chat(`/tag ${tagged.uuid} add pair`);
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], `as ${tagged.uuid} at @s if entity @s[tag=pair]`)), true, "the tagged cow carries the tag");
    const far = await settled(harness, summonAnimal(subject, "cow", subject.world([24.5, -60, 0.5])));
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], census)), false, "the tagged cow is excluded, a cow 24 blocks off is not counted");
    const near = await settled(harness, summonAnimal(subject, "cow", subject.world([6.5, -60, 0.5])));
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], census)), true, "an untagged cow inside 16 blocks is counted");
    assert.ok(far.isValid && near.isValid);
  });

  test(`NoAI merge then if data entity at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const { bot } = subject;
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], `if data entity ${cow.uuid} {NoAI:1b}`)), true, "summoned with NoAI:1b");
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [`data merge entity ${cow.uuid} {NoAI:0b}`], `if data entity ${cow.uuid} {NoAI:1b}`)), false, "merged to NoAI:0b");
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [`data merge entity ${cow.uuid} {NoAI:0b}`], `if data entity ${cow.uuid} {NoAI:0b}`)), true, "NoAI:0b is read as 0");
  });

  test(`InLove is 0 before a feed and 1..600 after at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    const reader = createMeasureReader(subject);
    const [before] = await settled(harness, reader.read([`run data get entity ${cow.uuid} InLove`]));
    assert.deepEqual(before, { present: true, raw: 0 }, "an unfed cow is not in love");
    await settled(harness, feedAnimal(subject, cow, "wheat", []));
    const [after] = await settled(harness, createMeasureReader(subject).read([`run data get entity ${cow.uuid} InLove`]));
    assert.equal(after!.present, true);
    assert.ok(after!.raw >= 1 && after!.raw <= 600, `in love for 1..600 ticks, read ${after!.raw}`);
  });

  test(`Pos reads scale and truncate at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([-3.5, -60, 0.5])));
    // One batch, one answer tick: the cow moves between ticks, so the two scales are compared to each other, not to a bot-side snapshot.
    const [x1000, x1, y] = await settled(harness, createMeasureReader(subject).read([
      `run data get entity ${cow.uuid} Pos[0] 1000`,
      `run data get entity ${cow.uuid} Pos[0]`,
      `run data get entity ${cow.uuid} Pos[1]`,
    ]));
    assert.equal(x1000!.present, true);
    assert.equal(x1!.present, true);
    assert.equal(Math.trunc(x1000!.raw / 1000), x1!.raw, "scale 1000 keeps the decimals that scale 1 truncates away");
    assert.ok(Math.abs(x1000!.raw / 1000 - x1!.raw) < 1, "scale 1000 is within one block of the truncated position");
    assert.deepEqual(y, { present: true, raw: -60 }, "y at scale 1: the cow stands at y -60");
  });

  test(`an absent read overwrites a stale key at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    const reader = createMeasureReader(subject);
    const [present] = await settled(harness, reader.read([`run data get entity ${cow.uuid} Pos[0] 1000`]));
    assert.equal(present!.present, true);
    const [absent] = await settled(harness, createMeasureReader(subject).read([`run data get entity ${NO_ENTITY} Pos[0] 1000`]));
    assert.deepEqual(absent, { present: false, raw: 0 }, "the same key is stored 0 0 for an absent read");
  });

  test(`unless entity of a killed uuid is 1 only after the kill's 20 ticks at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const { bot } = subject;
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    const killedAt = await settled(harness, subject.serverGameTime());
    bot.chat(`/kill ${cow.uuid}`);
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], `unless entity ${cow.uuid}`)), false, "still on the server at the kill");
    // The kill's answer comes one tick after the send, then the death animation runs 20 ticks: 21 ticks is past it.
    await serverReaches(harness, subject, killedAt + 21);
    assert.equal(await settled(harness, acknowledgedCommand({ bot }, [], `unless entity ${cow.uuid}`)), true, "gone after the death animation");
  });

  test(`a form not parsed gets no reply at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const replies: string[] = [];
    const listener = (text: string) => { if (text.startsWith(REPLY)) replies.push(text); };
    subject.bot.on("messagestr", listener);
    try {
      subject.bot.chat("/execute store success storage mine_ai:driver p_x int 1 if items entity @s hotbar.0 minecraft:wheat");
      subject.bot.chat(`/tellraw @s ${JSON.stringify([{ text: REPLY }, { nbt: "p_x", storage: "mine_ai:driver" }])}`);
      await ticks(harness, rate, 4);
      assert.deepEqual(replies, [], "an unparsed form is silent");
    } finally { subject.bot.off("messagestr", listener); }
  });

  test(`a skeleton batch of held-shooter still answers after the install at ${rate} tps`, async () => {
    const frame = arenaFrame({ x: 1024, z: 1536 });
    const harness = fakeHarnessFor(heldShooter.fixture, frame, { ticksPerSecond: rate });
    using _installed = harness.clock.install();
    const subject = fakeContractSubject(harness, frame);
    const tag = `held_${harness.bot.username}`;
    harness.bot.chat(`/tag @e[type=minecraft:wither_skeleton,limit=1,sort=nearest] add ${tag}`);
    const witness = heldWitnessCases(subject).find((item) => item.label === "unbreakable_support")!;
    assert.ok(witness, "the held-shooter witness exists");
    const replies: string[] = [];
    const listener = (text: string) => { replies.push(text); };
    harness.bot.on("messagestr", listener);
    try {
      harness.bot.chat(`/execute ${witness.yes} run tellraw @s ${JSON.stringify({ text: "skeleton-yes" })}`);
      await settled(harness, waitForCommandReply(harness.bot, () => replies.length > 0, { observedTicks: 40, stallMs: 30_000 }));
      assert.deepEqual(replies, ["skeleton-yes"]);
    } finally { harness.bot.off("messagestr", listener); }
  });

  test(`a mixed batch is silent, never stale, at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    const [first] = await settled(harness, createMeasureReader(subject).read([`if entity ${cow.uuid}`]));
    assert.deepEqual(first, { present: true, raw: 1 });
    // The second read is held-shooter's (no distance on its @e): the batch mixes both, and its reply has no part the fake can answer whole.
    await assert.rejects(settled(harness, createMeasureReader(subject).read([`if entity ${cow.uuid}`, "if entity @e[tag=nothing]"])), /reply missing/);
  });

  test(`a stopped server gives no reply to either real sender at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    harness.server.stop();
    await assert.rejects(settled(harness, acknowledgedCommand({ bot: subject.bot }, [], `if entity ${cow.uuid}`)), /server clock stalled/);
    await assert.rejects(settled(harness, createMeasureReader(subject).read([`run data get entity ${cow.uuid} InLove`])), /server stalled/);
    harness.server.resume();
  });

  test(`no tick listener is left after a batch at ${rate} tps`, async () => {
    const { harness, subject } = setUp(rate);
    using _installed = harness.clock.install();
    const cow = await settled(harness, summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5])));
    let live = 0;
    const onTick = harness.server.onTick.bind(harness.server);
    harness.server.onTick = (listener: () => void) => {
      live += 1;
      const off = onTick(listener);
      return () => {
        live -= 1;
        off();
      };
    };
    await settled(harness, acknowledgedCommand({ bot: subject.bot }, [`data merge entity ${cow.uuid} {NoAI:0b}`], `if data entity ${cow.uuid} {NoAI:0b}`));
    await settled(harness, createMeasureReader(subject).read([`run data get entity ${cow.uuid} InLove`]));
    assert.equal(live, 0);
  });
}
