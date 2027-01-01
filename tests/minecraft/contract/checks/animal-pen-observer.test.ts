// Fault probes for the pen and gate contract observers, not simulated game answers.
import assert from "node:assert/strict";
import { test, expect } from "bun:test";
import { Vec3 } from "vec3";
import { listenerCounts } from "../../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "../../arena/frame.ts";
import { fakeHarnessFor as sharedFakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { animalPenHolds } from "./animal-pen-holds.ts";
import { gateOpenShut } from "./gate-open-shut.ts";

const frame = arenaFrame(ZERO_ARENA);

/** Every probe here scripts what the gate does (or that nothing answers), so the shared fake's own gate answer is off. */
function fakeHarnessFor(fixture: Parameters<typeof sharedFakeHarnessFor>[0], arena: typeof frame, server: Parameters<typeof sharedFakeHarnessFor>[2] = {}, lagMs = 0, simulatePhysics = false, groundY?: number) {
  return sharedFakeHarnessFor(fixture, arena, server, lagMs, simulatePhysics, groundY, true);
}

for (const ticksPerSecond of [20, 10]) {
  for (const [axis, position, escaped] of [
    ["x", -1.49, false], ["x", -1.51, true], ["x", 2.49, false], ["x", 2.51, true],
    ["z", -1.49, false], ["z", -1.51, true], ["z", 2.49, false], ["z", 2.51, true],
  ] as const) {
    for (const observation of ["movement", "sample"] as const) test(`pen ${observation} at ${axis}=${position}, ${ticksPerSecond} tps`, async () => {
      const harness = fakeHarnessFor(animalPenHolds.fixture, frame, { ticksPerSecond }, 0, true, -61);
      using _installed = harness.clock.install();
      const { bot, clock } = harness;
      const subject = fakeContractSubject(harness, frame);
      const spot = new Vec3(axis === "x" ? position : 0.5, -60, axis === "z" ? position : 0.5);
      if (observation === "movement") clock.after(5_000, () => {
        const chicken = bot.entities[101]!;
        const previous = chicken.position;
        chicken.position = spot;
        bot.emit("entityMoved", chicken);
        chicken.position = previous;
      });
      let gateReads = 0;
      const probe = { ...subject, async blockIs(...args: Parameters<typeof subject.blockIs>) {
        if (observation === "sample" && args[1] === "oak_fence_gate" && ++gateReads === 2)
          bot.entities[101]!.position = spot;
        return subject.blockIs(...args);
      } };
      await expect(animalPenHolds.run(probe)).rejects.toThrow(
        escaped ? observation === "sample" ? /start: chicken.*escaped/ : /animal escaped or disappeared/ : /navigation into the pen/,
      );
    });
  }
  for (const occupant of ["clear", "chicken", "other"] as const) {
    test(`leaving with doorway ${occupant} at ${ticksPerSecond} tps`, async () => {
      const harness = fakeHarnessFor(animalPenHolds.fixture, frame, { ticksPerSecond }, 0, true, -61);
      using _installed = harness.clock.install();
      const { bot, clock, world, entities } = harness;
      const subject = fakeContractSubject(harness, frame);
      const gate = subject.world([0, -60, -2]);
      const write = bot._client.write;
      let openings = 0;
      bot._client.write = (...args: Parameters<typeof write>) => {
        const location = args[1]?.location;
        if (args[0] === "block_place" && location?.x === gate.x && location.y === gate.y && location.z === gate.z) {
          clock.after(50, () => {
            const open = !world.blockAt(gate)!.getProperties().open;
            if (open && ++openings === 2 && occupant !== "clear") {
              const position = gate.offset(0.5, 0, 0.5);
              if (occupant === "other") entities.spawn({ name: "zombie", position });
              else {
                const chicken = bot.entities[101]!;
                chicken.position = position;
                bot.emit("entityMoved", chicken);
              }
            }
            world.setCell(gate, { name: "oak_fence_gate", properties: { facing: "north", open } });
          });
        }
        return write.apply(bot._client, args);
      };
      if (occupant === "other") {
        await expect(animalPenHolds.run(subject)).rejects.toThrow(/no tracked animal was observed/);
        return;
      }
      const detail = JSON.parse((await animalPenHolds.run(subject))!);
      expect(detail.leaving.status).toBe(occupant === "chicken" ? "occupied" : "completed");
      if (occupant === "chicken") {
        expect(detail.leaving.animals.map((entity: { name: string }) => entity.name)).toContain("chicken");
        expect(detail.leaving.gate).toBe("open");
      } else {
        expect(detail.leaving.gate).toBe("closed");
      }
    });
  }
  for (const [leg, fault] of [
    ["entering", "crossed"], ["leaving", "crossed"], ["entering", "returned"], ["entering", "occupied"],
    ["entering", "fence"], ["entering", "closed"], ["entering", "gone"],
  ] as const) {
    test(`pen ${leg} ${fault} during passage at ${ticksPerSecond} tps`, async () => {
      const harness = fakeHarnessFor(animalPenHolds.fixture, frame, { ticksPerSecond }, 0, true, -61);
      using _installed = harness.clock.install();
      const { bot, clock, world } = harness;
      const subject = fakeContractSubject(harness, frame);
      const gate = subject.world([0, -60, -2]);
      const chicken = bot.entities[101]!;
      const write = bot._client.write;
      let openings = 0, closeAge = 0;
      bot._client.write = (...args: Parameters<typeof write>) => {
        const target = args[1]?.location;
        if (args[0] === "block_place" && target?.x === gate.x && target.y === gate.y && target.z === gate.z) {
          clock.after(50, () => {
            const open = !world.blockAt(gate)!.getProperties().open;
            if (open) openings++;
            world.setCell(gate, { name: "oak_fence_gate", properties: { facing: "north", open } });
            if (openings !== (leg === "entering" ? 1 : 2)) return;
            if (open) {
              chicken.position = gate.offset(0.5, 0, fault === "closed" || fault === "gone" ? 1.5 : 0.6);
              bot.emit("entityMoved", chicken);
              if (fault === "gone") bot.emit("entityGone", chicken);
            } else closeAge = bot.time.age;
            if ((open && (fault === "crossed" || fault === "returned" || fault === "occupied" || fault === "fence")) || (!open && fault === "closed")) {
              chicken.position = fault === "fence" ? gate.offset(-1.6, 0, 1) : gate.offset(0.5, 0, 0.4);
              bot.emit("entityMoved", chicken);
              if (fault !== "closed" && fault !== "fence") {
                chicken.position = gate.offset(0.5, 0, -1.2);
                bot.emit("entityMoved", chicken);
                if (fault === "returned") {
                  chicken.position = gate.offset(0.5, 0, 1.5);
                  bot.emit("entityMoved", chicken);
                }
                if (fault === "occupied") {
                  const cow = bot.entities[100]!;
                  cow.position = gate.offset(0.5, 0, 0.5);
                  bot.emit("entityMoved", cow);
                }
              }
            }
          });
        }
        return write.apply(bot._client, args);
      };
      if (fault !== "crossed" && fault !== "returned" && fault !== "occupied") {
        await expect(animalPenHolds.run(subject)).rejects.toThrow(
          fault === "gone" ? /chicken.*disappeared/ : /chicken.*at/,
        );
        return;
      }
      const detail = JSON.parse((await animalPenHolds.run(subject))!);
      expect(detail.crossed).toHaveLength(1);
      expect(detail.crossed[0].name).toBe("chicken");
      expect(detail.crossed[0].positionsOutside).toEqual([
        { x: 0.5, y: -60, z: -1.6 },
        { x: 0.5, y: -60, z: -3.2 },
      ]);
      expect(detail.crossed[0].gate).toBe("open");
      expect(detail.crossed[0].bot).toEqual(expect.objectContaining({ x: expect.any(Number), y: expect.any(Number), z: expect.any(Number) }));
      expect(detail.crossed[0].afterShut).toBe(fault === "returned" ? "inside" : "outside");
      if (fault === "occupied") {
        expect(detail.entering.status).toBe("occupied");
        expect(detail.shutBy).toBe("fixture");
      } else expect(bot.time.age - closeAge).toBeGreaterThanOrEqual(40);
      if (leg === "entering") expect(detail.leaving).toBeUndefined();
    });
  }
  for (const leg of ["entering", "leaving"] as const) {
    for (const [location, z, blocks] of [["blocks", 0.5, true], ["leans", 0.95, false]] as const) {
      test(`${leg} records animal that ${location} gate at ${ticksPerSecond} tps`, async () => {
        const harness = fakeHarnessFor(animalPenHolds.fixture, frame, { ticksPerSecond }, 0, true, -61);
        using _installed = harness.clock.install();
        const { bot, clock, world } = harness;
        const subject = fakeContractSubject(harness, frame);
        const gate = subject.world([0, -60, -2]);
        const write = bot._client.write;
        let openings = 0;
        bot._client.write = (...args: Parameters<typeof write>) => {
          const target = args[1]?.location;
          if (args[0] === "block_place" && target?.x === gate.x && target.y === gate.y && target.z === gate.z) {
            clock.after(50, () => {
              const open = !world.blockAt(gate)!.getProperties().open;
              if (open && ++openings === (leg === "entering" ? 1 : 2)) {
                const chicken = bot.entities[101]!;
                chicken.position = gate.offset(0.5, 0, z);
                bot.emit("entityMoved", chicken);
              }
              world.setCell(gate, { name: "oak_fence_gate", properties: { facing: "north", open } });
            });
          }
          return write.apply(bot._client, args);
        };
        const detail = JSON.parse((await animalPenHolds.run(subject))!);
        expect(detail[leg].status).toBe("occupied");
        expect(detail[leg].gate).toBe("open");
        expect(detail[leg].animals).toHaveLength(1);
        expect(detail[leg].animals[0].name).toBe("chicken");
        expect(detail[leg].animals[0].width).toBe(bot.entities[101]!.width);
        expect([detail[leg].animals[0].x, detail[leg].animals[0].y, detail[leg].animals[0].z])
          .toEqual([gate.x + 0.5, gate.y, gate.z + z]);
        expect(detail[leg].animals[0].intersectsClosedGate).toBe(blocks);
        expect(detail[leg].bot).toEqual({ x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z });
        if (leg === "entering") {
          expect(detail.samples).toHaveLength(13);
          expect(detail.ticks).toHaveLength(12);
          expect(detail.leaving).toBeUndefined();
        }
      });
    }
  }
  test(`entering rejects another route failure at ${ticksPerSecond} tps`, async () => {
    const harness = fakeHarnessFor(animalPenHolds.fixture, frame, { ticksPerSecond }, 0, true, -61);
    using _installed = harness.clock.install();
    await expect(animalPenHolds.run(fakeContractSubject(harness, frame))).rejects.toThrow(/navigation into the pen/);
  });
  test(`transient pen opening is latched at ${ticksPerSecond} tps`, async () => {
    const harness = fakeHarnessFor(animalPenHolds.fixture, frame, { ticksPerSecond }, 0, true, -61);
    using _installed = harness.clock.install();
    const { bot, clock } = harness;
    const subject = fakeContractSubject(harness, frame);
    const baseline = listenerCounts(bot);
    clock.after(5_000, () => {
      bot.emit(`blockUpdate:${subject.world([0, -60, -2])}` as "blockUpdate:(x, y, z)", null,
        { getProperties: () => ({ open: true }) } as never);
    });
    await expect(animalPenHolds.run(subject)).rejects.toThrow(/gate opened during the initial observation/);
    expect(listenerCounts(bot)).toEqual(baseline);
  });
  for (const stopped of [false, true]) {
    test(`gate answer missing, stopped=${stopped}, ${ticksPerSecond} tps`, async () => {
      const harness = fakeHarnessFor(gateOpenShut.fixture, frame, { ticksPerSecond });
      using _installed = harness.clock.install();
      const { bot, clock, server } = harness;
      const subject = fakeContractSubject(harness, frame);
      const botBefore = listenerCounts(bot), clientBefore = listenerCounts(bot._client);
      const timers = clock.pendingGlobalTimers(), write = bot._client.write, age = bot.time.age;
      if (stopped) server.stop();
      await expect(gateOpenShut.run(subject)).rejects.toThrow(stopped ? /server clock stalled/ : /observed tick window/);
      if (stopped) expect(bot.time.age).toBe(age);
      else expect(bot.time.age - age).toBeGreaterThanOrEqual(40);
      await clock.advance(5_000);
      expect(bot._client.write).toBe(write);
      expect(listenerCounts(bot)).toEqual(botBefore);
      expect(listenerCounts(bot._client)).toEqual(clientBefore);
      assert.equal(clock.pendingGlobalTimers(), timers);
    });
  }
  for (const delay of [40, 41]) {
    test(`gate update at tick ${delay}, ${ticksPerSecond} tps`, async () => {
      const harness = fakeHarnessFor(gateOpenShut.fixture, frame, { ticksPerSecond });
      using _installed = harness.clock.install();
      const { bot, clock, server, world } = harness;
      const subject = fakeContractSubject(harness, frame), cell = subject.world([2, -60, 0]);
      const write = bot._client.write;
      bot._client.write = (...args: Parameters<typeof write>) => {
        if (args[0] === "block_place") {
          const start = server.gameTime;
          const stop = clock.every(() => {
            if (server.gameTime - start >= delay) {
              stop();
              world.setCell(cell, { name: "oak_fence_gate", properties: { facing: "north", open: true } });
            }
          }, 25);
        }
        return write.apply(bot._client, args);
      };
      const probe = { ...subject, async blockIs(...args: Parameters<typeof subject.blockIs>) {
        if (args[2]?.open === true) throw new Error("reached postcondition");
        return subject.blockIs(...args);
      } };
      await expect(gateOpenShut.run(probe)).rejects.toThrow(delay === 40 ? /reached postcondition/ : /cannot prove|late/);
    });
  }
  test(`missing raw age packet fails at ${ticksPerSecond} tps`, async () => {
    const harness = fakeHarnessFor(gateOpenShut.fixture, frame, { ticksPerSecond });
    using _installed = harness.clock.install();
    const { bot, clock, world } = harness;
    const subject = fakeContractSubject(harness, frame), cell = subject.world([2, -60, 0]);
    const write = bot._client.write;
    const emit = bot._client.emit;
    // The fake sends the raw age packet at each time packet: this probe drops it, the packet a server never sent.
    bot._client.emit = (event: string | symbol, ...args: unknown[]) => event === "update_time" ? false : emit.call(bot._client, event, ...args);
    bot._client.write = (...args: Parameters<typeof write>) => {
      if (args[0] === "block_place") clock.after(50, () =>
        world.setCell(cell, { name: "oak_fence_gate", properties: { facing: "north", open: true } }));
      return write.apply(bot._client, args);
    };
    await expect(gateOpenShut.run(subject)).rejects.toThrow(/no raw age packet/);
  });
  test(`raw gate packets precede decoded updates at ${ticksPerSecond} tps`, async () => {
    const harness = fakeHarnessFor(gateOpenShut.fixture, frame, { ticksPerSecond });
    using _installed = harness.clock.install();
    const { bot, clock, world } = harness;
    const subject = fakeContractSubject(harness, frame), cell = subject.world([2, -60, 0]);
    const write = bot._client.write;
    bot._client.on("block_change", (packet: { type: number }) =>
      world.setCell(cell, { name: "oak_fence_gate", properties: { facing: "north", open: packet.type === 1 } }));
    bot._client.write = (...args: Parameters<typeof write>) => {
      if (args[0] === "block_place" && bot.entity.position.distanceTo(cell.offset(0.5, 0, 0.5)) < 4.5) {
        clock.after(50, () => { bot._client.emit("block_change", { location: cell, type: world.blockAt(cell)!.getProperties().open ? 0 : 1 }); });
      }
      return write.apply(bot._client, args);
    };
    const result = JSON.parse((await gateOpenShut.run(subject))!);
    const trace = result.trace as { name: string }[];
    const raw = trace.findIndex((entry) => entry.name === "block_change");
    expect(raw).toBeGreaterThanOrEqual(0);
    expect(trace.findIndex((entry) => entry.name === "blockUpdate")).toBeGreaterThan(raw);
  });
  test(`stalled look cannot send a late use at ${ticksPerSecond} tps`, async () => {
    const harness = fakeHarnessFor(gateOpenShut.fixture, frame, { ticksPerSecond });
    using _installed = harness.clock.install();
    const { bot, clock, server } = harness;
    const subject = fakeContractSubject(harness, frame);
    bot.lookAt = async () => { await clock.sleep(11_000); };
    const look = bot.lookAt;
    await expect(gateOpenShut.run(subject)).rejects.toThrow(/client look stalled/);
    await clock.advance(2_000);
    expect(bot.lookAt).toBe(look);
    expect(server.packets.filter((packet) => packet.name === "block_place")).toHaveLength(0);
  });
}
