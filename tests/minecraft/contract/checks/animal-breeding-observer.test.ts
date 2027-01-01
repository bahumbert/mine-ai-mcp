// Injected observer faults, not claims about animal behavior on the server.
import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { listenerCounts } from "../../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { animalFixture, feedAnimal, feedAnswer, summonAnimal, watchAnimals, type AnimalEvent } from "./animal-feed-love.ts";
import { confirmIsolatedPair, ownedNewborns, releasePair, runBreedingMatrix, youngSeen } from "./animal-breed-young.ts";
import { activateSafely } from "./animal-shear-milk.ts";
import { refeedWindow } from "./animal-rest-refuses.ts";

test("the observer records a status without leaving a game-time query behind", () => {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalFixture, frame);
  using _timers = harness.clock.install();
  const subject = fakeContractSubject(harness, frame);
  let queries = 0;
  const probe = { ...subject, serverGameTime: () => { queries++; return Promise.resolve(0); } };
  const before = listenerCounts(harness.bot._client);
  const observer = watchAnimals(probe);
  harness.bot._client.emit("entity_status", { entityId: 7, entityStatus: 18 });
  observer.stop();
  expect(observer.events).toHaveLength(1);
  expect(queries).toBe(0);
  expect(listenerCounts(harness.bot._client)).toEqual(before);
});

test("injected baby observations respect baseline, timing, metadata and distance", () => {
  const heart: AnimalEvent = { kind: "status", age: 100, value: {} };
  const baby = (id: number, age: number, distance = 1, mobAge = "baby"): AnimalEvent => ({
    kind: "metadata", age, value: { id, uuid: String(id), name: "cow", age: mobAge, distances: [distance, 9], position: [0, 0, 0] },
  });

  const baseline = new Set([1]);
  expect(youngSeen([baby(9, 100), heart, baby(1, 120), baby(2, 120, 1, "adult"), baby(2, 680)], baseline, "cow", heart)
    .map(entry => entry.entity.id)).toEqual([2]);
  expect(youngSeen([heart, baby(2, 740)], baseline, "cow", heart)).toHaveLength(0);
  expect(() => youngSeen([heart, baby(2, 700)], baseline, "cow", heart)).toThrow(/cannot prove/);
  expect(() => youngSeen([heart, baby(2, 120, 9)], baseline, "cow", heart)).toThrow(/not near/);
  expect(() => youngSeen([heart, baby(2, 120), baby(3, 120)], baseline, "cow", heart)).toThrow(/at most one/);
});

test("an injected 8-block miss or invalid row does not discard later matrix rows", async () => {
  const called: string[] = [];
  const result = await runBreedingMatrix(async (animal, _food, distance) => {
    called.push(`${animal}/${distance}`);
    if (animal === "cow" && distance === 2) throw new Error("injected fixture fault");
    return { animal, distance, babies: distance === 8 ? [] : [1] };
  });
  expect(called).toEqual(["cow/2", "cow/8", "chicken/2", "chicken/8"]);
  expect(result.rows.map(row => `${row.animal}/${row.distance}`)).toEqual(["cow/8", "chicken/2", "chicken/8"]);
  expect(result.failures).toEqual(["cow/2: invalid trial: Error: injected fixture fault"]);
  const missingControls = await runBreedingMatrix(async (animal, _food, distance) => ({ animal, distance, babies: [] }));
  expect(missingControls.rows).toHaveLength(4);
  expect(missingControls.failures).toEqual(["cow: 2-block control had no baby", "chicken: 2-block control had no baby"]);
});

test("injected late, missing, duplicate and wrong-slot answers cannot pass a feed", () => {
  const send: AnimalEvent = { kind: "feed", age: 100, value: { food: "wheat" } };
  const heart = (age: number): AnimalEvent => ({ kind: "status", age, value: { entityId: 7, entityStatus: 18 } });
  const slot = (age: number, number = 36, count = 1, item: string | null = "wheat"): AnimalEvent =>
    ({ kind: "slot", age, value: { slot: number, count, item } });
  expect(feedAnswer([heart(100), send, heart(120), slot(120)], send, 7, 36, 2, true)).toEqual(heart(120));
  for (const events of [
    [send, heart(140), slot(120)], [send, heart(120), slot(140)],
    [send, slot(120)], [send, heart(120)], [send, heart(120), heart(120), slot(120)],
    [send, heart(120), slot(120, 37)], [send, heart(120), slot(120, 36, 0)],
    [send, heart(120), slot(120, 36, 1, "dirt")],
  ]) expect(() => feedAnswer(events, send, 7, 36, 2, true)).toThrow();
  expect(feedAnswer([send], send, 7, 36, 2, false)).toBeUndefined();
  expect(() => feedAnswer([send, heart(120)], send, 7, 36, 2, false)).toThrow();
  expect(() => feedAnswer([send, slot(120)], send, 7, 36, 2, false)).toThrow();
  expect(() => feedAnswer([send, slot(120, 36, 2, "dirt")], send, 7, 36, 2, false)).toThrow();
  expect(feedAnswer([send, heart(120), slot(120, 36, 0, null)], send, 7, 36, 1, true)).toEqual(heart(120));
});

test("an injected late refeed cannot pass the provisional immediate window", () => {
  const birth: AnimalEvent = { kind: "metadata", age: 100, value: {} };
  expect(refeedWindow(birth, { kind: "feed", age: 200, value: {} })).toEqual({ min: 81, max: 119 });
  expect(() => refeedWindow(birth, { kind: "feed", age: 220, value: {} })).toThrow(/too late/);
});

for (const fault of ["none", "server-refusal", "unloaded", "invalid", "baby", "out-of-reach", "wrong-hand", "wrong-count"] as const) {
  test(`injected ${fault} feed precondition`, async () => {
    const frame = arenaFrame(ZERO_ARENA);
    const harness = fakeHarnessFor(animalFixture, frame);
    using _timers = harness.clock.install();
    const { bot, clock } = harness;
    const subject = fakeContractSubject(harness, frame);
    const target = harness.entities.spawn({ name: "cow", position: subject.world([2.5, -60, 0.5]) });
    const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(bot.version);
    const commands: string[] = [];
    let writes = 0;
    bot.chat = command => {
      commands.push(command);
      if (!command.startsWith("/tellraw @s ")) return;
      const message = JSON.parse(command.slice("/tellraw @s ".length)) as { text?: string }[];
      bot.emit("messagestr", `${message[0]!.text}${fault === "server-refusal" ? 0 : 1}`, "system", new ChatMessage("reply"));
    };
    bot._client.write = name => { if (name === "use_entity") writes++; };
    bot.activateEntity = async entity => {
      if (fault === "unloaded") delete bot.entities[entity.id];
      if (fault === "invalid") entity.isValid = false;
      if (fault === "baby") Reflect.set(entity.metadata, bot.registry.entitiesByName.cow!.metadataKeys!.indexOf("baby"), true);
      if (fault === "out-of-reach") entity.position.x += 8;
      if (fault === "wrong-hand") bot.setQuickBarSlot(bot.inventory.items().find(item => item.name === "wheat_seeds")!.slot - bot.inventory.hotbarStart);
      if (fault === "wrong-count") bot.heldItem!.count--;
      bot._client.write("use_entity", { target: entity.id });
    };
    const probe = { ...subject, teleportFeet: async (position: typeof bot.entity.position) => { bot.entity.position = position.clone(); } };
    const pending = clock.settle(feedAnimal(probe, target, "wheat", []), 2_000);
    if (fault === "none") {
      await pending;
      expect(writes).toBe(1);
      expect(commands.some(command => command.includes("distance=..3,gamemode=survival") && command.includes("weapon.mainhand minecraft:wheat[count=2]"))).toBe(true);
    } else {
      await expect(pending).rejects.toThrow();
      expect(writes).toBe(0);
    }
  });
}

test("injected unrelated newborns are not claimed for cleanup", () => {
  const birthStatus: AnimalEvent = { kind: "status", age: 100, value: { entityId: 1, entityStatus: 18 } };
  const newborn = (id: number, distance = 1): AnimalEvent => ({
    kind: "metadata", age: 100, value: { id, uuid: String(id), name: "cow", age: "baby", distances: [distance] },
  });
  const events = [newborn(4), birthStatus, newborn(5), newborn(6, 9), newborn(7)];
  expect(ownedNewborns(events, 1, new Set([7]), "cow", [1, 2])).toEqual([5]);
  expect(ownedNewborns(events, 2, new Set(), "cow", [1, 2])).toEqual([]);
  expect(ownedNewborns([birthStatus, newborn(5), newborn(8)], 0, new Set(), "cow", [1, 2])).toEqual([]);
});

test("an injected late look cannot send an interaction after activation times out", async () => {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalFixture, frame);
  using _timers = harness.clock.install();
  const { bot, clock } = harness;
  const subject = fakeContractSubject(harness, frame);
  let writes = 0;
  bot.lookAt = async () => { await clock.sleep(12_000); };
  bot.activateEntity = async target => {
    await bot.lookAt(target.position);
    writes++;
  };
  const target = bot.entity;
  const activation = activateSafely(subject, target);
  await expect(clock.settle(activation, 11_000)).rejects.toThrow();
  await clock.advance(2_000);
  expect(writes).toBe(0);
});

test("an injected disconnect retires the pending interaction and its listener", async () => {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalFixture, frame);
  using _timers = harness.clock.install();
  const { bot, clock } = harness;
  const subject = fakeContractSubject(harness, frame);
  let writes = 0;
  bot.lookAt = async () => { await clock.sleep(1_000); };
  bot.activateEntity = async target => {
    await bot.lookAt(target.position);
    writes++;
  };
  const listeners = listenerCounts(bot);
  const activation = activateSafely(subject, bot.entity);
  bot.emit("end", "injected observer disconnect");
  await expect(clock.settle(activation, 1_000)).rejects.toThrow(/disconnected/);
  await clock.advance(2_000);
  expect(writes).toBe(0);
  expect(listenerCounts(bot)).toEqual(listeners);
});

function pairProbe(answers: number[][]) {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalFixture, frame);
  const { bot, clock } = harness;
  const subject = fakeContractSubject(harness, frame);
  const parents = [bot.entity, bot.entity];
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(bot.version);
  bot.chat = command => {
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length)) as { text: string };
    bot.emit("messagestr", `${message.text}${answers.flat().join(" ")}`, "system", new ChatMessage("reply"));
  };
  return { harness, clock, subject, parents };
}

const released = [[1, 1], [1, 1], [0, 0], [0, 0], [1, 300], [1, 300], [0, 0],
  [1, 0], [1, -60_000], [1, 0], [1, 2_000], [1, -60_000], [1, 0]];

test("injected valid fixture replies pass and report release distance", async () => {
  const setup = pairProbe([[1, 1], [1, 1], [0, 0]]);
  using _timers = setup.clock.install();
  await setup.clock.settle(confirmIsolatedPair(setup.subject, "cow", setup.parents), 1_000);
  const release = pairProbe(released);
  expect((await release.clock.settle(releasePair(release.subject, release.parents, "wheat"), 1_000)).distance).toBe(2);
});

for (const [name, answers] of [
  ["missing ownership", [[0, 0], [1, 1], [0, 0]]],
  ["another animal nearby", [[1, 1], [1, 1], [1, 1]]],
] as const) {
  test(`injected ${name} invalidates isolation`, async () => {
    const setup = pairProbe(answers.map(row => [...row]));
    using _timers = setup.clock.install();
    await expect(setup.clock.settle(confirmIsolatedPair(setup.subject, "cow", setup.parents), 1_000)).rejects.toThrow();
  });
}

for (const [name, index, fault] of [
  ["missing parent", 0, [0, 0]], ["AI still disabled", 2, [1, 1]], ["expired love", 4, [1, 0]],
  ["food not stowed", 6, [1, 1]], ["missing position", 7, [0, 0]],
] as const) {
  test(`injected ${name} invalidates release`, async () => {
    const answers = released.map(value => [...value]);
    answers[index] = [...fault];
    const setup = pairProbe(answers);
    using _timers = setup.clock.install();
    await expect(setup.clock.settle(releasePair(setup.subject, setup.parents, "wheat"), 1_000)).rejects.toThrow();
  });
}

for (const ticksPerSecond of [20, 10]) {
  for (const stopped of [false, true]) {
    test(`missing summon answer, stopped=${stopped}, ${ticksPerSecond} tps`, async () => {
      const frame = arenaFrame(ZERO_ARENA);
      // The eighth argument withholds the entity commands' answers: the fake answers `/summon` by default (fake-bot-entity-commands).
      const harness = fakeHarnessFor(animalFixture, frame, { ticksPerSecond }, 0, false, undefined, false, true);
      using _timers = harness.clock.install();
      const { bot, clock, server } = harness;
      const subject = fakeContractSubject(harness, frame);
      const listeners = listenerCounts(bot);
      const timers = clock.pendingGlobalTimers();
      const age = bot.time.age;
      if (stopped) server.stop();
      const work = summonAnimal(subject, "cow", subject.world([2.5, -60, 0.5]));
      await expect(clock.settle(work, 32_000)).rejects.toThrow(stopped ? /server clock stalled/ : /summon not observed/);
      if (stopped) expect(bot.time.age).toBe(age);
      else expect(bot.time.age - age).toBeGreaterThanOrEqual(60);
      await clock.advance(2_000);
      expect(listenerCounts(bot)).toEqual(listeners);
      assert.equal(clock.pendingGlobalTimers(), timers);
    });
  }
}
