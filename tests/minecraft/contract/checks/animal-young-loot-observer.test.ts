// Fault injections test the loot observer, not Minecraft's animal-loot behavior.
import assert from "node:assert/strict";
import test from "node:test";
import type { Entity } from "prismarine-entity";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject, serverContractSubject } from "../subject.ts";
import { animalYoungLoot } from "./animal-young-loot.ts";

type Fault = "none" | "early-item" | "wrong-item" | "wrong-killer" | "adult-at-40" | "young-at-41" | "young-at-4" | "young-past-4" | "stop-before" | "stop-after" | "stop-query";
const LOOT: Readonly<Record<string, string>> = { cow: "beef", sheep: "mutton", chicken: "chicken" };
const EVENTS = ["entitySpawn", "entityDead", "entityUpdate", "entityHurt", "entityGone", "messagestr"] as const;

/** Inject traces into the observer; these are adversarial answers, not game measurements. */
async function observeFault(ticksPerSecond: number, fault: Fault): Promise<string> {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(animalYoungLoot.fixture, frame, { ticksPerSecond });
  const { bot, clock, server, entities, combat } = harness;
  using _timers = clock.install();
  const subject = fakeContractSubject(harness, frame);
  let sawQueryTimer = false;
  if (fault === "stop-query") {
    subject.serverGameTime = serverContractSubject(bot, frame).serverGameTime;
    bot.chat = command => {
      if (!command.startsWith("/tellraw @s ")) return;
      sawQueryTimer = clock.pendingGlobalTimers() > 0;
      server.answer(() => bot.emit("messagestr", `contract-gametime ${server.gameTime}`, "system", {} as never));
    };
  } else subject.serverGameTime = async () => server.gameTime;
  const cancelTicks: (() => void)[] = [];
  const after = (ticks: number, run: () => void) => {
    const due = server.gameTime + ticks;
    const off = server.onTick(() => { if (server.gameTime >= due) { off(); run(); } });
    cancelTicks.push(off);
  };
  const drop = (mob: Entity, name: string, distance = 0) => {
    entities.spawn({ name: "item", position: mob.position.offset(distance, 0, 0), item: { name, count: 1 } });
  };
  let young = false;
  let current: Entity | undefined;
  subject.summonMob = async (name, position, nbt) => {
    young = nbt?.includes("Age:-24000") === true;
    const keys = bot.registry.entitiesByName[name]!.metadataKeys!;
    const metadata: unknown[] = [];
    metadata[keys.indexOf("baby")] = young;
    metadata[keys.indexOf("health")] = 1;
    const mob = current = entities.spawn({ name, position, metadata });
    if (fault === "early-item" && !young) after(1, () => drop(mob, "stick"));
    if (fault === "stop-before") server.stop();
    return mob;
  };
  if (fault === "wrong-killer") bot.attack = mob => combat.kill(mob.id);
  const onDeath = (mob: Entity) => {
    if (mob !== current) return;
    Reflect.set(mob, "drops", []); // the fake's measured loot would add to the fault's own drops: the injected trace is the only loot
    if (fault === "stop-query") { server.stop(); return; }
    if (fault === "stop-after") { after(3, () => server.stop()); return; }
    if (young) {
      if (fault === "young-at-41") after(41, () => drop(mob, "beef"));
      if (fault === "young-at-4") drop(mob, "beef", 4);
      if (fault === "young-past-4") drop(mob, "beef", 4.01);
      return;
    }
    if (fault === "early-item") return;
    if (fault === "wrong-item") { drop(mob, "stick"); return; }
    const loot = LOOT[mob.name!];
    assert.ok(loot !== undefined);
    if (fault === "adult-at-40") after(40, () => drop(mob, loot));
    else drop(mob, loot);
  };
  bot.prependListener("entityDead", onDeath);
  const added = listenersAddedSince(bot);
  const initialTimers = clock.pendingGlobalTimers();
  try {
    const result = await animalYoungLoot.run(subject).then(() => "PASS", error => `REJECT ${String(error.message)}`);
    const age = bot.time.age;
    await clock.advance(10_025);
    for (const event of EVENTS) assert.equal(added(event), 0, `${fault}: leaked ${event} listener`);
    assert.equal(clock.pendingGlobalTimers(), initialTimers, `${fault}: global timers not retired`);
    if (fault === "stop-query") assert.ok(sawQueryTimer, "the stopped game-time query armed a global timer");
    if (fault.startsWith("stop-")) assert.equal(bot.time.age, age, `${fault}: stopped server age moved`);
    return result;
  } finally {
    bot.off("entityDead", onDeath);
    for (const cancel of cancelTicks) cancel();
  }
}

for (const ticksPerSecond of [20, 10]) {
  for (const [fault, expected] of [
    ["none", /^PASS/u],
    ["early-item", /grown cow yielded no identified loot/u],
    ["wrong-item", /grown cow yielded no identified loot/u],
    ["wrong-killer", /died without a bot-sourced hurt/u],
    ["adult-at-40", /no identified loot certainly.*ambiguous/su],
    ["young-at-41", /timing is ambiguous/u],
    ["young-at-4", /young cow dropped an item/u],
    ["young-past-4", /^PASS/u],
    ["stop-before", /server is stalled/u],
    ["stop-after", /server is stalled/u],
    ["stop-query", /server is stalled/u],
  ] as const) {
    test(`loot observer handles injected ${fault} at ${ticksPerSecond} tps and retires listeners and timers`, async () => {
      assert.match(await observeFault(ticksPerSecond, fault), expected);
    });
  }
}
