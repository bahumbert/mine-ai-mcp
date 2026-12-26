import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { WindowsExports } from "prismarine-windows";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { readRecentEvents } from "../actions/read-recent-events/read-recent-events.js";
import { botEventInputSchema, parseLastDeath, readNotificationSummary, SqlBotData } from "../bot-data/index.js";
import { readDeathRowsOp } from "../bot-data/operations/deaths.js";
import { closeSqlDatabase } from "../bot-data/sql-bot-data.js";
import { persistentBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { personalRespawnObservation, recordPersonalRespawn } from "../actions/portal-entry/respawn-knowledge.js";
import { Vec3 } from "vec3";
import { type FakeBot, type FakeBotOptions, type FakeClock, createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../test-support/fake-bot/index.js";
import { captureStderr, settleWrites } from "../test-support/stderr.js";
import { ChatCommandRing } from "./chat-commands.js";
import { hearDamageTypes } from "../test-support/damage-types.js";
import { observePlayerEvents } from "./player-events.js";

/** A bot at (12.5, 64, -3.25); `added(event)` counts the listeners on `event` beyond the idle bot's own. */
function playerBot(username = "MineAI") {
  const { bot, chat } = createFakeBot({ username, position: { x: 12.5, y: 64, z: -3.25 } });
  return { bot, chat, added: listenersAddedSince(bot) };
}

test("closing the last player observer releases lazy respawn knowledge and reuse observes resets", () => {
  const { bot, added } = playerBot();
  const data = SqlBotData.create({ storage: { kind: "temporary" },
    identity: { worldId: "respawn-release", scope: { kind: "bot", botId: bot.username } } });
  const first = observePlayerEvents(bot, data, () => undefined);
  const second = observePlayerEvents(bot, data, () => undefined);
  try {
    assert.equal(added("spawnReset"), 0, "retaining a consumer must remain lazy");
    recordPersonalRespawn(bot, { x: 8, y: 64, z: 8 });
    first(); first();
    assert.equal(added("spawnReset"), 1, "another live consumer keeps invalidation");
    bot.emit("spawnReset");
    assert.equal(personalRespawnObservation(bot), null);
    recordPersonalRespawn(bot, { x: 9, y: 64, z: 9 });
    second(); second();
    assert.equal(added("spawnReset"), 0, "last close removes the original lazy listener");
    const next = observePlayerEvents(bot, data, () => undefined);
    try {
      assert.equal(personalRespawnObservation(bot), null, "unobserved gaps cannot retain a bed claim");
      recordPersonalRespawn(bot, { x: 10, y: 64, z: 10 });
      bot.emit("spawnReset");
      assert.equal(personalRespawnObservation(bot), null);
    } finally { next(); }
    assert.equal(added("spawnReset"), 0);
  } finally { first(); second(); data.close(); }
});

test("records incoming and outgoing player messages while notifying only for incoming ones", async (t) => {
  const { bot, added } = playerBot();
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-message-test", scope: { kind: "bot", botId: bot.username } },
  });
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(() => {
    stopObserving();
    data.close();
  });

  bot.emit("chat", "Alex", "MineAI, can you bring wood?", null, {} as never, null);
  bot.emit("chat", "MineAI", "Yes, I can.", null, {} as never, null);
  bot.emit("whisper", "Steve", "meet me at spawn", null, {} as never, null);

  assert.deepEqual(await readNotificationSummary(data, bot.username), {
    unreadCount: 2,
    recentPreview: ["Alex: MineAI, can you bring wood?", "Steve: meet me at spawn"],
    hint: "Use read_recent_events to read and advance through recent events.",
  });

  const result = await readRecentEvents(data, bot.username, 50);
  assert.deepEqual(
    result.events.map(({ summary, payload }) => ({ summary, payload })),
    [
      {
        summary: "Alex: MineAI, can you bring wood?",
        payload: {
          username: "Alex",
          channel: "chat",
          direction: "incoming",
          message: "MineAI, can you bring wood?",
          addressed: true,
        },
      },
      {
        summary: "MineAI: Yes, I can.",
        payload: {
          username: "MineAI",
          channel: "chat",
          direction: "outgoing",
          message: "Yes, I can.",
          addressed: false,
        },
      },
      {
        summary: "Steve: meet me at spawn",
        payload: {
          username: "Steve",
          channel: "whisper",
          direction: "incoming",
          message: "meet me at spawn",
          addressed: false,
        },
      },
    ],
  );
  assert.deepEqual(await readNotificationSummary(data, bot.username), { unreadCount: 0 });

  stopObserving();
  stopObserving();
  assert.equal(added("chat"), 0);
  assert.equal(added("whisper"), 0);
  assert.equal(added("death"), 0);
  bot.emit("chat", "Alex", "after close", null, {} as never, null);
  assert.equal((await readRecentEvents(data, bot.username, 50)).events.length, 0);
});

test("the player death event requires a finite exact position", () => {
  const event = {
    type: "player_death",
    observedAt: "2026-08-30T00:00:00.000Z",
    summary: "RuntimeBot died.",
    payload: { dimension: "overworld", position: { x: 12.5, y: 64, z: -3.25 }, cause: null },
  };

  assert.deepEqual(botEventInputSchema.parse(event), event);
  for (const invalidCoordinate of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() =>
      botEventInputSchema.parse({
        ...event,
        payload: { ...event.payload, position: { ...event.payload.position, x: invalidCoordinate } },
      }),
    );
  }
});

test("death requests cancellation once, records one event, and detaches without touching other listeners", async (t) => {
  const { bot, added } = playerBot("RuntimeBot");
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-death-test", scope: { kind: "bot", botId: bot.username } },
  });
  const cancellations: string[] = [];
  let unrelatedDeaths = 0;
  const unrelatedListener = () => {
    unrelatedDeaths += 1;
  };
  bot.on("death", unrelatedListener);
  const stopObserving = observePlayerEvents(bot, data, (reason) => {
    cancellations.push(reason);
    bot.entity.position.x = 99;
    return { kind: "idle", reason };
  });
  t.after(() => {
    stopObserving();
    data.close();
  });

  bot.emit("death");

  assert.deepEqual(cancellations, ["RuntimeBot died."]);
  assert.equal(unrelatedDeaths, 1);
  assert.deepEqual(await readNotificationSummary(data, bot.username), {
    unreadCount: 1,
    recentPreview: ["RuntimeBot died at 12.5, 64, -3.25 in ov..."],
    hint: "Use read_recent_events to read and advance through recent events.",
  });
  const page = await readRecentEvents(data, bot.username, 50);
  assert.equal(page.events.length, 1);
  assert.deepEqual(page.events[0]?.payload, {
    dimension: "overworld",
    position: { x: 12.5, y: 64, z: -3.25 },
    cause: null,
    worldAge: 24_000,
    context: {
      lastAlive: null,
      food: 20,
      held: null,
      armour: { head: null, chest: null, legs: null, feet: null },
      carriesWeapon: false,
      bestMelee: null,
      carried: [],
      enclosed: false,
      place: { inCave: false, surfaceY: 63, hostiles: [] },
      respawn: null,
    },
  });
  assert.deepEqual(parseLastDeath((await data.run(readDeathRowsOp, { botId: bot.username })).last), {
    botId: "RuntimeBot", dimension: "overworld",
    position: { x: 12.5, y: 64, z: -3.25 },
    observedAt: page.events[0]!.observedAt, cause: null,
  });

  stopObserving();
  stopObserving();
  assert.equal(added("death"), 1);
  assert.equal(added("health"), 0);
  bot.emit("death");
  assert.equal(unrelatedDeaths, 2);
  assert.deepEqual(cancellations, ["RuntimeBot died."]);
  assert.equal((await readRecentEvents(data, bot.username, 50)).events.length, 0);
});

/** A bot with a sword in hand and a helmet on, observed; `deathContext()` reads the context of the one death it records. */
function armedBot(username: string, options: Partial<FakeBotOptions> = {}, whenCancelled: () => void = () => undefined) {
  const harness = createFakeBot({
    username,
    position: { x: 12.5, y: 64, z: -3.25 },
    slots: { 36: { name: "iron_sword" }, 5: { name: "iron_helmet" } },
    ...options,
  });
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: `player-events-context-${username}`, scope: { kind: "bot", botId: username } },
  });
  const stopObserving = observePlayerEvents(harness.bot, data, whenCancelled);
  return {
    ...harness,
    data,
    async deathContext() {
      const events = (await readRecentEvents(data, username, 50)).events.filter((event) => event.type === "player_death");
      assert.equal(events.length, 1, "one death event");
      const event = events[0];
      return event?.type === "player_death" ? event.payload.context : undefined;
    },
    close() {
      stopObserving();
      data.close();
    },
  };
}

test("records the last alive vitals and the gear at death", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = armedBot("Gear", { clock, position: { x: 1, y: 64, z: 1 } });
  t.after(() => f.close());

  f.combat.setHealth(14, 9);
  await clock.advance(1_200);
  f.combat.setHealth(0, 9);

  // Review 2026-11-07 S4: the event's summary carries the state line; the notification preview stays on the first line.
  assert.deepEqual((await readNotificationSummary(f.data, "Gear")).recentPreview, ["Gear died at 1, 64, 1 in overworld."]);
  const [event] = (await readRecentEvents(f.data, "Gear", 50)).events;
  assert.equal(
    event?.summary,
    "Gear died at 1, 64, 1 in overworld.\n" +
      "State at death: held iron_sword; armour head iron_helmet; food 9; last health 14 (1.2 s before); in the open; open sky; no hostile near; respawn unknown",
  );

  assert.deepEqual(event?.type === "player_death" ? event.payload.context : undefined, {
    lastAlive: { health: 14, food: 9, saturation: 5, msBefore: 1_200 },
    food: 9,
    held: "iron_sword",
    armour: { head: "iron_helmet", chest: null, legs: null, feet: null },
    carriesWeapon: true,
    bestMelee: "iron_sword",
    carried: [{ item: "iron_helmet", count: 1 }, { item: "iron_sword", count: 1 }],
    enclosed: false,
    respawn: null,
    place: { inCave: false, surfaceY: 63, hostiles: [] },
  });
  assert.equal(f.bot.heldItem, null, "the server cleared the hands after the cause packet, as measured");
});

test("a death with no cause packet reads what it finds, before the cancel empties the hands", async (t) => {
  let emptied = false;
  const f = armedBot("NoPacket", {}, () => {
    emptied = true;
    f.inventory.clearAll();
  });
  t.after(() => f.close());

  f.bot.emit("death");

  assert.equal(emptied, true);
  const context = await f.deathContext();
  assert.equal(context?.lastAlive, null, "no health reading came before");
  assert.equal(context?.held, "iron_sword");
  assert.equal(context?.armour.head, "iron_helmet");
});

test("a second life starts with its own last alive reading and the gear it has then", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = armedBot("Twice", { clock });
  t.after(() => f.close());

  f.combat.setHealth(0, 20);
  f.combat.setHealth(20, 20);
  await clock.advance(300);
  f.combat.setHealth(0, 20);

  const deaths = (await readRecentEvents(f.data, "Twice", 50)).events.flatMap((event) => (event.type === "player_death" ? [event.payload.context] : []));
  assert.deepEqual(deaths.map((context) => context?.lastAlive), [null, { health: 20, food: 20, saturation: 5, msBefore: 300 }]);
  assert.deepEqual(deaths.map((context) => context?.held), ["iron_sword", null], "the first death cleared the hands");
});

test("the second death's context carries the first wake", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = armedBot("WakeTwice", { clock });
  t.after(() => f.close());
  f.server.setRespawnPoint(new Vec3(40.5, 64, 40.5));
  f.combat.setHealth(0, 20);
  await clock.advance(2_000);
  f.bot.entity.position.x += 12;
  f.combat.setHealth(0, 20);
  const deaths = (await readRecentEvents(f.data, "WakeTwice", 50)).events.filter((event) => event.type === "player_death");
  const second = deaths[1];
  assert.equal(second?.type, "player_death");
  if (second?.type === "player_death") {
    assert.deepEqual(second.payload.context?.respawn, { kind: "last_wake", dimension: "overworld", x: 40.5, y: 64, z: 40.5, distance: 12 });
    assert.match(second.summary, /respawn where it last respawned, 12 blocks away/);
  }
});

test("death records the cause packet's world age and carried inventory", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = armedBot("Age", { clock, slots: { 9: { name: "bread", count: 5 }, 36: { name: "iron_sword" }, 5: { name: "iron_helmet" } } });
  t.after(() => f.close());
  f.bot._client.emit("death_combat_event", { playerId: f.bot.entity.id });
  await clock.advance(1_000);
  f.bot.emit("death");
  const event = (await readRecentEvents(f.data, "Age", 50)).events[0];
  assert.equal(event?.type, "player_death");
  if (event?.type !== "player_death") return;
  assert.equal(Reflect.get(event.payload, "worldAge"), 24_000);
  assert.deepEqual(Reflect.get(event.payload.context!, "carried"), [
    { item: "bread", count: 5 }, { item: "iron_helmet", count: 1 }, { item: "iron_sword", count: 1 },
  ]);
});

test("death without a cause reads the current age and stale cause age is cleared", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = armedBot("AgeReset", { clock });
  t.after(() => f.close());
  f.bot._client.emit("death_combat_event", { playerId: f.bot.entity.id });
  f.combat.setHealth(20, 20);
  f.inventory.clearAll();
  await clock.advance(1_000);
  f.bot.emit("death");
  const event = (await readRecentEvents(f.data, "AgeReset", 50)).events[0];
  assert.equal(event?.type === "player_death" && Reflect.get(event.payload, "worldAge"), 24_020);
  assert.equal(event?.type === "player_death" && event.payload.context?.held, null);
});

test("death before the first time packet is still recorded without an age", async (t) => {
  const f = armedBot("NoTime", { server: { timePacketYet: false } });
  t.after(() => f.close());
  f.bot._client.emit("death_combat_event", { playerId: f.bot.entity.id });
  f.bot.emit("death");
  const event = (await readRecentEvents(f.data, "NoTime", 50)).events[0];
  assert.equal(event?.type, "player_death");
  if (event?.type === "player_death") assert.equal("worldAge" in event.payload, false);
});

test("death census reads chest player slots, equipment and summed stacks", async (t) => {
  for (const [name, slots, expected] of [
    ["Chest", { 5: { name: "iron_helmet" }, 45: { name: "shield" } }, [{ item: "bread", count: 7 }, { item: "iron_helmet", count: 1 }, { item: "shield", count: 1 }]],
    ["EquipmentOnly", { 5: { name: "iron_helmet" }, 45: { name: "shield" } }, [{ item: "iron_helmet", count: 1 }, { item: "shield", count: 1 }]],
    ["Stacks", { 9: { name: "bread", count: 5 }, 36: { name: "bread", count: 3 } }, [{ item: "bread", count: 8 }]],
  ] as const) {
    const f = armedBot(name, { slots });
    t.after(() => f.close());
    if (name === "Chest") {
      const windows = (createRequire(import.meta.url)("prismarine-windows") as (version: string) => WindowsExports)(f.bot.version);
      const chest = windows.createWindow(1, "minecraft:generic_9x3", "Chest");
      chest.updateSlot(chest.inventoryStart, itemOf(f.bot.registry, "bread", 7));
      f.bot.currentWindow = chest;
      f.bot._client.emit("death_combat_event", { playerId: f.bot.entity.id });
    }
    f.bot.emit("death");
    assert.deepEqual((await f.deathContext())?.carried, expected, name);
  }
});

const BED = { x: 20.5, y: 64, z: -3.25 };
for (const [name, options, setUp, expected] of [
  [
    "the world spawn when no bed is known",
    {},
    (bot: FakeBot) => void (bot.spawnPoint = new Vec3(0, 70, 0)),
    { kind: "world_spawn", dimension: "overworld", x: 0, y: 70, z: 0, distance: Math.hypot(12.5, 6, 3.25) },
  ],
  [
    "a known bed, with its distance",
    {},
    (bot: FakeBot) => {
      recordPersonalRespawn(bot, BED);
      bot.spawnPoint = new Vec3(0, 70, 0);
    },
    { kind: "bed", dimension: "overworld", ...BED, distance: 8 },
  ],
  [
    "a bed in another dimension than the death, with no distance",
    { dimension: "the_nether" },
    (bot: FakeBot) => recordPersonalRespawn(bot, BED),
    { kind: "bed", dimension: "overworld", ...BED, distance: null },
  ],
] as const) {
  test(`the respawn of a death is ${name}`, async (t) => {
    const f = armedBot("Spawns", options);
    t.after(() => f.close());
    setUp(f.bot);

    f.combat.setHealth(0, 20);

    assert.deepEqual((await f.deathContext())?.respawn, expected);
  });
}

test("two bots keep their own last alive readings", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const first = armedBot("First", { clock });
  const second = armedBot("Second", { clock });
  t.after(() => {
    first.close();
    second.close();
  });

  first.combat.setHealth(7, 4);
  second.combat.setHealth(18, 20);
  await clock.advance(500);
  first.combat.setHealth(0, 4);
  second.combat.setHealth(0, 20);

  assert.deepEqual((await first.deathContext())?.lastAlive, { health: 7, food: 4, saturation: 5, msBefore: 500 });
  assert.deepEqual((await second.deathContext())?.lastAlive, { health: 18, food: 20, saturation: 5, msBefore: 500 });
});

test("a respawn into another dimension records one event; a respawn in the same dimension records none", async () => {
  const { bot, added } = playerBot("RuntimeBot");
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-dimension-test", scope: { kind: "bot", botId: bot.username } },
  });
  const stopObserving = observePlayerEvents(bot, data, () => undefined);

  bot.emit("respawn");
  assert.equal((await readRecentEvents(data, bot.username, 50)).events.length, 0);

  bot.game.dimension = "the_nether";
  bot.emit("respawn");
  assert.equal((await readRecentEvents(data, bot.username, 50)).events.length, 0, "respawn still has departure coordinates");
  Object.assign(bot.entity.position, { x: 18.5, y: 56, z: 26.5 });
  bot.emit("forcedMove");
  const events = (await readRecentEvents(data, bot.username, 50)).events;
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "player_dimension_change");
  assert.equal(events[0]?.summary, "RuntimeBot arrived in the_nether from overworld.");
  if (events[0]?.type === "player_dimension_change") {
    assert.deepEqual(events[0].payload, {
      from: "overworld",
      to: "the_nether",
      position: { x: 18.5, y: 56, z: 26.5 },
    });
  }

  stopObserving();
  assert.equal(added("respawn"), 0);
  assert.equal(added("forcedMove"), 0);
  data.close();
});

function lockedStore(t: TestContext, botId: string) {
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const data = storage.open("player-events-lock", { kind: "bot", botId });
  if (data.location.kind !== "persistent") throw new Error("Expected persistent SQL bot data.");
  const writer = new DatabaseSync(data.location.file);
  storage.alsoClose(() => {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    closeSqlDatabase(writer);
  });
  return { data, lock: () => writer.exec("BEGIN IMMEDIATE"), release: () => writer.exec("ROLLBACK") };
}

test("a chat message during a database lock does not throw out of the listener", async (t) => {
  const { bot } = playerBot("LockedBot");
  const { data, lock, release } = lockedStore(t, bot.username);
  const stderr = captureStderr(t);
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(stopObserving);

  lock();
  assert.doesNotThrow(() => bot.emit("chat", "Alex", "first, during the lock", null, {} as never, null));
  await settleWrites();
  assert.ok(stderr.some((line) => line.startsWith("[minecraft-bot-data] recordEvent failed: ")), "the lost event leaves a line naming the failed write");
  release();
  bot.emit("chat", "Alex", "second, after the lock", null, {} as never, null);

  assert.deepEqual((await readRecentEvents(data, bot.username, 50)).events.map((event) => event.summary), ["Alex: second, after the lock"]);
});

test("death still cancels the foreground action when the event write fails", (t) => {
  const { bot } = playerBot("LockedBot");
  const { data, lock } = lockedStore(t, bot.username);
  captureStderr(t);
  const cancellations: string[] = [];
  const stopObserving = observePlayerEvents(bot, data, (reason) => void cancellations.push(reason));
  t.after(stopObserving);

  lock();
  assert.doesNotThrow(() => bot.emit("death"));

  assert.deepEqual(cancellations, ["LockedBot died."]);
});

test("a dimension arrival whose write fails does not throw out of the forcedMove listener", (t) => {
  const { bot } = playerBot("LockedBot");
  const { data, lock } = lockedStore(t, bot.username);
  captureStderr(t);
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(stopObserving);

  lock();
  bot.game.dimension = "the_nether";
  bot.emit("respawn");
  assert.doesNotThrow(() => bot.emit("forcedMove"));
});

test("a chat message after the store closed does not throw", async (t) => {
  const { bot } = playerBot("ClosedBot");
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-closed", scope: { kind: "bot", botId: bot.username } },
  });
  const stderr = captureStderr(t);
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(stopObserving);

  data.close();

  assert.doesNotThrow(() => bot.emit("chat", "Alex", "after the shutdown", null, {} as never, null));
  await settleWrites();
  assert.equal(stderr.length, 1, "the closed store leaves one line");
  assert.match(stderr[0] ?? "", /^\[minecraft-bot-data\] recordEvent failed: /);
});

test("records talk heard through Localized Chat once, as incoming chat with its distance", async (t) => {
  const { bot, chat, added } = playerBot("Theo");
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-local-chat-test", scope: { kind: "bot", botId: bot.username } },
  });
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(() => data.close());

  chat.hearSystem("[From 12.0 blocks away] <Ayla> hi Theo");
  // The sender's own echo is a plain `<Name> text` system line, which Mineflayer's `chat` already reads (spike result 4).
  chat.hearSystem("<Theo> my own echo");
  chat.hearSystem("[From x blocks away] <Ayla> not a distance");
  // Vanilla talk arrives as a player's chat line: the localized pattern must not record it a second time.
  chat.hearPlayer("Ayla", "hi");

  const events = (await readRecentEvents(data, bot.username, 50)).events.map(({ payload }) => payload);
  assert.deepEqual(events, [
    { username: "Ayla", channel: "chat", direction: "incoming", message: "hi Theo", addressed: true, distance: 12 },
    { username: "Theo", channel: "chat", direction: "outgoing", message: "my own echo", addressed: false },
    { username: "Ayla", channel: "chat", direction: "incoming", message: "hi", addressed: false },
  ]);

  stopObserving();
  assert.equal(added("chat:localChat"), 0);
  let heardAfterStop = false;
  bot.on("chat:localChat" as "chat", () => {
    heardAfterStop = true;
  });
  chat.hearSystem("[From 3.0 blocks away] <Ayla> after the stop");
  assert.equal(heardAfterStop, false, "the pattern is removed with the observer");
});

test("localized talk during a database lock does not throw out of the listener", async (t) => {
  const { bot, chat } = playerBot("LockedBot");
  const { data, lock, release } = lockedStore(t, bot.username);
  const stderr = captureStderr(t);
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(stopObserving);

  lock();
  assert.doesNotThrow(() => chat.hearSystem("[From 20.0 blocks away] <Alex> first, during the lock"));
  await settleWrites();
  assert.ok(stderr.some((line) => line.startsWith("[minecraft-bot-data] recordEvent failed: ")), "the lost event leaves a line naming the failed write");
  release();
  chat.hearSystem("[From 20.0 blocks away] <Alex> second, after the lock");

  assert.deepEqual((await readRecentEvents(data, bot.username, 50)).events.map((event) => event.summary), ["Alex: second, after the lock"]);
});

/**
 * A bot with a player "Alex", a zombie six blocks off, an arrow near her, and the store the runtime writes to; `hurts()` reads
 * the `hurt_by` events, `lost()` the health each took. `swing()` is Alex's hit with its `damage_event` alone: the health update
 * is the test's to send (`combat.setHealth`). `added(event)` counts the observer's listeners.
 */
function hurtScene(t: TestContext, clock?: FakeClock, server?: FakeBotOptions["server"]) {
  const harness = createFakeBot({ username: "MineAI", position: { x: 0.5, y: 64, z: 0.5 }, clock, server });
  const { bot, entities, combat } = harness;
  hearDamageTypes(bot);
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-hurt-test", scope: { kind: "bot", botId: bot.username } },
  });
  const added = listenersAddedSince(bot);
  const stopObserving = observePlayerEvents(bot, data, () => undefined);
  t.after(() => {
    stopObserving();
    data.close();
  });
  const player = entities.spawn({ name: "player", type: "player", username: "Alex", position: { x: 2.5, y: 64, z: 0.5 } });
  const zombie = entities.spawn({ name: "zombie", type: "hostile", position: { x: -5.5, y: 64, z: 0.5 } });
  const arrow = entities.spawn({ name: "arrow", type: "projectile", position: { x: 2.5, y: 65, z: 0.5 } });
  const events = async () => (await readRecentEvents(data, bot.username, 50)).events;
  // Each read pages past what it returned, so the rows are kept here.
  const seen: Awaited<ReturnType<typeof events>> = [];
  const rows = async () => {
    const page = await events();
    seen.push(...page);
    return seen;
  };
  const hurts = async () => (await rows()).flatMap((event) => (event.type === "hurt_by" ? [{ summary: event.summary, payload: event.payload }] : []));
  const lost = async () => (await hurts()).map(({ payload }) => payload.lost);
  const swing = () =>
    void bot._client.emit("damage_event", { entityId: bot.entity.id, sourceTypeId: 0, sourceCauseId: player.id + 1, sourceDirectId: player.id + 1 });
  return { bot, combat, player, zombie, arrow, entities, server: harness.server, added, rows, hurts, lost, swing, stopObserving };
}

test("a player's hit records hurt_by naming the player, its damage kind, nothing hostile beside the bot and the wall-clock time", async (t) => {
  // Live the two clocks read unrelated values (uptime vs epoch): the wall step makes a start taken on the wrong one visible.
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  using _installed = clock.install();
  clock.stepWallClock(5_000);
  const { combat, player, hurts } = hurtScene(t, clock);
  const at = Date.now();
  combat.hurtBot(2, player.id, undefined, "player_attack");

  const [hurt, ...rest] = await hurts();
  assert.equal(rest.length, 0);
  assert.equal(hurt?.summary, "Alex hurt MineAI (player_attack).");
  assert.deepEqual({ ...hurt?.payload, at: undefined }, { attacker: "Alex", direct: null, kind: "player_attack", near: [], lost: 2, at: undefined });
  assert.equal((hurt?.payload as { at: number }).at, at);
});

test("an arrow from a player records the shooter with direct arrow and kind arrow", async (t) => {
  const { combat, player, arrow, hurts } = hurtScene(t);
  combat.hurtBot(2, player.id, arrow.id);

  assert.deepEqual((await hurts()).map(({ payload }) => ({ ...payload, at: undefined })), [{ attacker: "Alex", direct: "arrow", kind: "arrow", near: [], lost: 2, at: undefined }]);
});

test("the kind is the registry's name for the packet's type, minecraft: dropped; an id the registry lacks, or none, is unknown", async (t) => {
  const { bot, combat, player, hurts } = hurtScene(t);
  combat.hurtBot(2, player.id, undefined, "thorns");
  bot._client.emit("damage_event", { entityId: bot.entity.id, sourceTypeId: 9_999, sourceCauseId: player.id + 1, sourceDirectId: player.id + 1 });
  bot._client.emit("damage_event", { entityId: bot.entity.id, sourceCauseId: player.id + 1, sourceDirectId: player.id + 1 });
  combat.setHealth(10);

  assert.deepEqual((await hurts()).map(({ payload }) => payload.kind), ["thorns", "unknown", "unknown"]);
});

for (const ticksPerSecond of [20, 10]) {
  const tickMs = 1_000 / ticksPerSecond;

  test(`a health drop 39 world ticks after the hit still counts, the hit kept at its own time, at ${ticksPerSecond} tps`, async (t) => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { combat, hurts, lost, swing } = hurtScene(t, clock, { ticksPerSecond });
    const at = Date.now();
    swing();
    await clock.advance(39 * tickMs);
    assert.deepEqual(await lost(), [], "the hit still waits for its health update");
    combat.setHealth(13);

    assert.deepEqual(await lost(), [7]);
    assert.equal((await hurts())[0]?.payload.at, at);
  });

  test(`a hit that drops no health is written with lost 0 once the world age moved 40 ticks, at ${ticksPerSecond} tps`, async (t) => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { lost, swing } = hurtScene(t, clock, { ticksPerSecond });
    swing();
    await clock.advance(39 * tickMs);
    assert.deepEqual(await lost(), []);
    await clock.advance(tickMs);

    assert.deepEqual(await lost(), [0]);
    assert.equal(clock.pendingGlobalTimers(), 0, "the written hit leaves no timer");
  });
}

test("with the world age standing still, a hit is written with lost 0 at the real-time backstop", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { server, lost, swing } = hurtScene(t, clock);
  server.stop();
  swing();
  await clock.advance(9_999);
  assert.deepEqual(await lost(), []);
  await clock.advance(1);

  assert.deepEqual(await lost(), [0]);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("two hits before one health drop: the first took nothing, the last took the drop", async (t) => {
  const { combat, lost, swing } = hurtScene(t);
  swing();
  swing();
  assert.deepEqual(await lost(), []);
  combat.setHealth(13);

  assert.deepEqual(await lost(), [0, 7]);
});

test("a health update that lowers no health, as food eaten, leaves the hit waiting", async (t) => {
  const { combat, lost, swing } = hurtScene(t);
  swing();
  combat.setHealth(20, 15);
  assert.deepEqual(await lost(), []);
  combat.setHealth(16);

  assert.deepEqual(await lost(), [4]);
});

test("a killing hit took the health that was left, and its row comes before the death's", async (t) => {
  const { combat, player, rows } = hurtScene(t);
  combat.setHealth(6);
  combat.hurtBot(100, player.id, undefined, "player_attack");

  assert.deepEqual(
    (await rows()).map((event) => [event.type, event.type === "hurt_by" ? event.payload.lost : null]),
    [["hurt_by", 6], ["player_death", null]],
  );
});

test("stopping the observer writes a waiting hit, and leaves no listener and no timer", async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { combat, added, lost, swing, stopObserving } = hurtScene(t, clock);
  swing();
  stopObserving();
  stopObserving();

  assert.deepEqual(await lost(), [0]);
  assert.equal(added("health"), 0);
  assert.equal(added("time"), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
  combat.setHealth(13);
  await clock.advance(10_000);
  assert.deepEqual(await lost(), [0], "nothing is written twice");
});

test("near names each hostile within 4 blocks of the bot once, sorted: a 4-block zombie and a 2-block zombie give one zombie; a 4.5-block creeper is left out", async (t) => {
  const { combat, player, entities, hurts } = hurtScene(t);
  entities.spawn({ name: "zombie", type: "hostile", position: { x: -1.5, y: 64, z: 0.5 } });
  entities.spawn({ name: "zombie", type: "hostile", position: { x: -3.5, y: 64, z: 0.5 } });
  entities.spawn({ name: "creeper", type: "hostile", position: { x: 0.5, y: 64, z: -1.5 } });
  entities.spawn({ name: "creeper", type: "hostile", position: { x: -4.0, y: 64, z: 0.5 } });
  combat.hurtBot(2, player.id, undefined, "player_attack");

  assert.deepEqual((await hurts()).map(({ payload }) => payload.near), [["creeper", "zombie"]]);
});

test("damage with no player as its cause records nothing: a mob, no cause, the bot itself, an unknown entity, a hit on someone else", async (t) => {
  const { bot, combat, player, zombie, hurts } = hurtScene(t);
  const packet = (entityId: number, cause: number) => bot._client.emit("damage_event", { entityId, sourceTypeId: 0, sourceCauseId: cause, sourceDirectId: cause });
  combat.hurtBot(2, zombie.id);
  combat.hurtBot(2, null);
  combat.hurtBot(2, bot.entity.id);
  packet(bot.entity.id, 9_000);
  packet(player.id, bot.entity.id + 1);
  assert.deepEqual(await hurts(), []);
});

test("the damage listener is removed with the observer", async (t) => {
  const { combat, player, stopObserving, hurts } = hurtScene(t);
  stopObserving();
  combat.hurtBot(2, player.id);
  assert.deepEqual(await hurts(), []);
});

/** A bot observed with command lines on (`commands`), or off; `events()` is what `read_recent_events` would give. */
function commandBot(t: TestContext, commands: boolean) {
  const { bot, chat } = playerBot();
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "player-events-commands-test", scope: { kind: "bot", botId: bot.username } },
  });
  const ring = new ChatCommandRing();
  const stopObserving = observePlayerEvents(bot, data, () => undefined, commands ? { prefix: "!", ring } : undefined);
  t.after(() => {
    stopObserving();
    data.close();
  });
  return {
    bot,
    chat,
    data,
    ring,
    events: async () => (await readRecentEvents(data, bot.username, 50)).events.map(({ summary }) => summary),
    ringed: () => ring.after(undefined).commands.map(({ username, channel, message }) => `${channel}:${username}:${message}`),
  };
}

test("an incoming command line goes to the ring and is not recorded, so no brain reads it; the bot's own line is", async (t) => {
  const { bot, data, events, ringed } = commandBot(t, true);

  bot.emit("chat", "Tom", "!bots", null, {} as never, null);
  bot.emit("whisper", "Tom", "!bot stop ayla", null, {} as never, null);
  bot.emit("chat", "Tom", "  !BOT stop x", null, {} as never, null);
  bot.emit("chat", "Ayla", "!bot", null, {} as never, null);
  bot.emit("chat", "MineAI", "!bots", null, {} as never, null);

  assert.deepEqual(ringed(), ["chat:Tom:!bots", "whisper:Tom:!bot stop ayla", "chat:Tom:  !BOT stop x", "chat:Ayla:!bot"]);
  assert.deepEqual(await events(), ["MineAI: !bots"]);
  assert.deepEqual(await readNotificationSummary(data, bot.username), { unreadCount: 0 });
});

test("a line that only holds or resembles a command is ordinary chat", async (t) => {
  const { bot, events, ringed } = commandBot(t, true);

  bot.emit("chat", "Tom", "hello !bots", null, {} as never, null);
  bot.emit("chat", "Tom", "!botany", null, {} as never, null);

  assert.deepEqual(ringed(), []);
  assert.deepEqual(await events(), ["Tom: hello !bots", "Tom: !botany"]);
});

test("a command line heard through Localized Chat goes to the ring too, and other localized talk is recorded", async (t) => {
  const { chat, events, ringed } = commandBot(t, true);

  chat.hearSystem("[From 12.0 blocks away] <Tom> !bots");
  chat.hearSystem("[From 12.0 blocks away] <Tom> hello there");

  assert.deepEqual(ringed(), ["chat:Tom:!bots"]);
  assert.deepEqual(await events(), ["Tom: hello there"]);
});

test("without command lines on, !bots is recorded as it always was", async (t) => {
  const { bot, events, ringed } = commandBot(t, false);

  bot.emit("chat", "Tom", "!bots", null, {} as never, null);

  assert.deepEqual(await events(), ["Tom: !bots"]);
  assert.deepEqual(ringed(), []);
});
