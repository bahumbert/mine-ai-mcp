// Observe animals in a closed pen before and after navigation through its gate.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import { createMovements, createNavigationRuntime, exactBlockGoal } from "../../../../src/navigation/index.ts";
import { blockClass } from "../../../../src/navigation/mineflayer/world.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, afterServerTicks, answerArrives } from "../server-answer.ts";
import { holdsWhileMoving, settleWithin, type ContractSubject, type LocalPoint } from "../subject.ts";
import { markNow, restTicksSince, tickOf } from "./server-tick-marks.ts";

const AXIS = [-2, -1, 0, 1, 2] as const;
const GATE = [0, -60, -2] as const;
const START = [0.5, -60, -4.5] as const;
const CENTRE = [0, -60, 0] as const;
const animals = ["cow", "chicken"] as const;
const ring = AXIS.flatMap((x) => AXIS.filter((z) => Math.abs(x) === 2 || Math.abs(z) === 2).map((z) => [x, z] as const));

function insideRing(subject: ContractSubject, position: Point): boolean {
  const centre = subject.world(CENTRE);
  return position.x >= centre.x - 1.5 && position.x <= centre.x + 2.5 &&
    position.z >= centre.z - 1.5 && position.z <= centre.z + 2.5;
}

type Point = { x: number; y: number; z: number };
type Crossing = { id: number; name: string; positionsOutside: Point[]; bot: Point; gate: "open" };

function throughGate(subject: ContractSubject, before: Point, after: Point): boolean {
  const gate = subject.world(GATE);
  const fraction = (gate.z + 0.5 - before.z) / (after.z - before.z);
  if (!(fraction >= 0 && fraction <= 1)) return false;
  const x = before.x + fraction * (after.x - before.x);
  const y = before.y + fraction * (after.y - before.y);
  return x >= gate.x && x <= gate.x + 1 && y >= gate.y && y < gate.y + 1.5;
}

function point({ x, y, z }: Point): Point {
  return { x, y, z };
}

/** Find both fixture animals without accepting an entity from another lane. */
async function findAnimals(subject: ContractSubject): Promise<Entity[]> {
  const find = (name: string) => Object.values(subject.bot.entities).find(
    (entity) => entity.name === name && insideRing(subject, entity.position),
  );
  await answerArrives(subject, () => animals.every((name) => find(name) !== undefined), "pen animals were not loaded");
  return animals.map((name) => find(name)!);
}

/** Record each animal from the current client entity list and reject missing or escaped ones. */
function sampleAnimals(subject: ContractSubject, tracked: readonly Entity[], label: string) {
  return tracked.map(({ id, name }) => {
    const entity = subject.bot.entities[id];
    assert.ok(entity, `${label}: ${name} ${id} is not loaded`);
    const { x, y, z } = entity.position;
    assert.ok(insideRing(subject, entity.position),
      `${label}: ${name} ${id} escaped at ${x},${y},${z}`);
    return { name, id, x, y, z, age: subject.bot.time.age };
  });
}

/** Route to one exact cell without breaking or placing any part of the pen. */
async function walkTo(subject: ContractSubject, navigation: ReturnType<typeof createNavigationRuntime>, cell: LocalPoint) {
  const controller = new AbortController();
  const pending = navigation.navigate({
    movements: createMovements(subject.bot, { allowDigging: false, scaffolding: false }),
    goal: exactBlockGoal(subject.world(cell)),
    signal: controller.signal,
  });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    assert.ok(await holdsWhileMoving(subject, () => settled, () => subject.bot.time.age, ANSWER_WALL_MS), `navigation to ${cell}: server stalled`);
    return await pending;
  } finally {
    if (!settled) {
      controller.abort("contract navigation stalled");
      const joined = await settleWithin(subject, pending, ANSWER_WALL_MS);
      assert.ok(joined !== null, `navigation to ${cell} did not settle after cancellation`);
    }
  }
}

/** Snapshot tracked bodies intersecting the same doorway volume navigation protects. */
function animalsInGate(subject: ContractSubject, tracked: readonly Entity[]) {
  const gate = subject.world(GATE);
  const block = subject.bot.blockAt(gate);
  assert.equal(block?.name, "oak_fence_gate", "gate missing from client world after occupied route");
  const properties = Object.fromEntries(Object.entries(block.getProperties()).map(([key, value]) => [key, String(value)]));
  const closed = blockClass(subject.bot).fromProperties(block.type, { ...properties, open: "false" }, 0);
  assert.ok(closed.shapes.length > 0, "closed gate has no collision shape");
  return tracked.filter((animal) => {
    if (subject.bot.entities[animal.id] !== animal) return false;
    const { x, y, z } = animal.position;
    return x + animal.width / 2 > gate.x && x - animal.width / 2 < gate.x + 1 &&
      z + animal.width / 2 > gate.z && z - animal.width / 2 < gate.z + 1 &&
      y + animal.height > gate.y && y < gate.y + 1.5;
  }).map(({ id, name, position, width, height }) => ({
    id, name, x: position.x, y: position.y, z: position.z, width, height,
    intersectsClosedGate: closed.shapes.some(([x1, y1, z1, x2, y2, z2]) =>
      position.x + width / 2 > gate.x + x1 && position.x - width / 2 < gate.x + x2 &&
      position.y + height > gate.y + y1 && position.y < gate.y + y2 &&
      position.z + width / 2 > gate.z + z1 && position.z - width / 2 < gate.z + z2),
  }));
}

async function occupiedRoute(subject: ContractSubject, tracked: readonly Entity[], leg: "entering" | "leaving",
  route: Awaited<ReturnType<typeof walkTo>>) {
  if (route.status === "completed") return null;
  const gate = subject.world(GATE);
  assert.equal(route.reason, `Arrived with an unrestored doorway. Doorway at ${gate.x},${gate.y},${gate.z}: An entity occupies the doorway.`,
    `navigation ${leg === "entering" ? "into" : "out of"} the pen: ${JSON.stringify(route)}`);
  const occupants = animalsInGate(subject, tracked);
  assert.ok(occupants.length > 0, "navigation reported an occupied doorway, but no tracked animal was observed there");
  const open = await subject.blockIs(gate, "oak_fence_gate", { open: true });
  const closed = await subject.blockIs(gate, "oak_fence_gate", { open: false });
  assert.ok(open || closed, `gate disappeared after the occupied ${leg} route`);
  const { x, y, z } = subject.bot.entity.position;
  return { status: "occupied", gate: open ? "open" : "closed", animals: occupants, bot: { x, y, z }, route };
}

async function crossingOutcome(subject: ContractSubject, tracked: readonly Entity[], crossed: Crossing[], escapes: string[],
  watch: { begin(): void; opened(): boolean }) {
  const gate = subject.world(GATE);
  const open = await subject.blockIs(gate, "oak_fence_gate", { open: true });
  const closed = await subject.blockIs(gate, "oak_fence_gate", { open: false });
  assert.ok(open || closed, "gate disappeared after the crossing route");
  if (open) {
    const block = subject.bot.blockAt(gate);
    assert.equal(block?.name, "oak_fence_gate", "client gate missing after the crossing route");
    const properties = Object.fromEntries(Object.entries(block.getProperties()).map(([key, value]) => [key, String(value)]));
    await subject.setBlock(gate, { name: "oak_fence_gate", properties: { ...properties, open: false } });
  }
  assert.equal(await subject.blockIs(gate, "oak_fence_gate", { open: false }), true, "gate was not shut after crossing");
  watch.begin();
  await restTicksSince(subject, markNow(subject), 40, "animals after the gate shut");
  assert.equal(watch.opened(), false, "gate opened during the crossing follow-up");
  assert.equal(await subject.blockIs(gate, "oak_fence_gate", { open: false }), true, "gate was not shut after the crossing follow-up");
  for (const animal of tracked) {
    if (subject.bot.entities[animal.id] !== animal) escapes.push(`${animal.name} ${animal.id} disappeared`);
  }
  assert.equal(escapes.length, 0, `an animal escaped or disappeared after crossing: ${JSON.stringify(escapes)}`);
  return {
    gateAfterRoute: open ? "open" : "closed",
    shutBy: open ? "fixture" : "navigation",
    crossed: crossed.map((entry) => ({
      ...entry, afterShut: insideRing(subject, subject.bot.entities[entry.id]!.position) ? "inside" : "outside",
    })),
  };
}

function observePen(subject: ContractSubject, tracked: readonly Entity[]) {
  const gate = subject.world(GATE);
  const gateStates: unknown[] = [];
  const escapes: string[] = [];
  const crossed: Crossing[] = [];
  const positions = new Map(tracked.map((animal) => [animal.id, point(animal.position)]));
  let observingClosed = true, openedWhileClosed = false;
  const onUpdate = (_before: unknown, after: { getProperties(): { open?: unknown } } | null) => {
    const open = after?.getProperties().open;
    gateStates.push(open);
    if (observingClosed && open !== false) openedWhileClosed = true;
  };
  const onMoved = (entity: Entity) => {
    const before = positions.get(entity.id);
    if (!before) return;
    const { x, y, z } = entity.position;
    const after = point(entity.position);
    const wasInside = insideRing(subject, before), isInside = insideRing(subject, after);
    positions.set(entity.id, after);
    if (wasInside !== isInside) {
      const block = subject.bot.blockAt(gate);
      const open = block?.name === "oak_fence_gate" && block.getProperties().open === true;
      if (observingClosed || !open || !throughGate(subject, before, after)) {
        escapes.push(`${entity.name} ${entity.id} at ${x},${y},${z} (gate ${open ? "open" : "not open"})`);
      } else if (!isInside && !crossed.some(({ id }) => id === entity.id)) {
        const name = tracked.find(({ id }) => id === entity.id)?.name;
        assert.ok(name, `tracked animal ${entity.id} has no name`);
        crossed.push({ id: entity.id, name, positionsOutside: [], bot: point(subject.bot.entity.position), gate: "open" });
      }
    }
    const crossing = crossed.find(({ id }) => id === entity.id);
    if (!isInside && crossing) crossing.positionsOutside.push(after);
  };
  const onGone = (entity: Entity) => {
    if (tracked.some(({ id }) => id === entity.id)) escapes.push(`${entity.name} ${entity.id} disappeared`);
  };
  const event = `blockUpdate:${gate}` as "blockUpdate:(x, y, z)";
  subject.bot.on(event, onUpdate);
  subject.bot.on("entityMoved", onMoved);
  subject.bot.on("entityGone", onGone);
  return {
    gateStates, escapes, crossed,
    begin() { observingClosed = true; openedWhileClosed = false; },
    opened() { return openedWhileClosed; },
    route() { observingClosed = false; },
    stop() {
      subject.bot.off(event, onUpdate);
      subject.bot.off("entityMoved", onMoved);
      subject.bot.off("entityGone", onGone);
    },
  };
}

export const animalPenHolds: ContractCheck = {
  name: "animal-pen-holds",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  fakePhysics: true,
  waitsForFake: "a4 and a later measured animal-AI fake",
  fixture: {
    cells: Object.fromEntries([
      ...AXIS.flatMap((x) => AXIS.map((z) => [`${x},-61,${z}`, "grass_block"])),
      ...ring.map(([x, z]) => [`${x},-60,${z}`, x === 0 && z === -2
        ? { name: "oak_fence_gate", properties: { facing: "north", open: false } }
        : "oak_fence"]),
    ]),
    carried: {},
    position: START,
    entities: [
      { name: "cow", position: [-0.5, -60, 0.5], nbt: "{Age:0}" },
      { name: "chicken", position: [1.5, -60, 0.5], nbt: "{Age:0}" },
    ],
  },
  async run(subject) {
    const gate = subject.world(GATE);
    for (const [x, z] of ring) {
      const isGate = x === 0 && z === -2;
      assert.equal(await subject.blockIs(subject.world([x, -60, z]), isGate ? "oak_fence_gate" : "oak_fence",
        isGate ? { open: false } : undefined), true, `pen perimeter missing at ${x},${z}`);
    }
    const tracked = await findAnimals(subject);
    const samples: ReturnType<typeof sampleAnimals>[] = [];
    const watch = observePen(subject, tracked);
    const { gateStates, escapes, crossed } = watch;
    try {
      assert.equal(await subject.blockIs(gate, "oak_fence_gate", { open: false }), true, "gate was not shut at the start of the watch");
      samples.push(sampleAnimals(subject, tracked, "start"));
      const start = markNow(subject);
      const startTick = await tickOf(subject, start);
      const ticks: number[] = [];
      for (let index = 1; index <= 12; index += 1) {
        await restTicksSince(subject, start, 200 * index, `pen observation ${index}`);
        samples.push(sampleAnimals(subject, tracked, `observation ${index}`));
        ticks.push(await tickOf(subject, markNow(subject)));
      }
      assert.equal(watch.opened(), false, "gate opened during the initial observation");
      assert.equal(escapes.length, 0, `an animal escaped or disappeared during the initial observation: ${JSON.stringify(escapes)}`);
      assert.equal(await subject.blockIs(gate, "oak_fence_gate", { open: false }), true, "gate opened during the observation");
      watch.route();
      await using navigation = createNavigationRuntime(subject.bot);
      const entering = await walkTo(subject, navigation, CENTRE);
      assert.equal(escapes.length, 0, `an animal escaped or disappeared while entering: ${JSON.stringify(escapes)}`);
      const occupiedEntering = await occupiedRoute(subject, tracked, "entering", entering);
      assert.equal(escapes.length, 0, `an animal escaped or disappeared while entering: ${JSON.stringify(escapes)}`);
      if (crossed.length) {
        return JSON.stringify({ samples, startTick, ticks, gateStates, ...(occupiedEntering && { entering: occupiedEntering }),
          ...await crossingOutcome(subject, tracked, crossed, escapes, watch) });
      }
      if (occupiedEntering) return JSON.stringify({ samples, startTick, ticks, gateStates, entering: occupiedEntering });
      assert.equal(await subject.blockIs(gate, "oak_fence_gate", { open: false }), true, "gate was not shut after entering");
      const route = await walkTo(subject, navigation, [0, -60, -5]);
      assert.ok(gateStates.includes(true), `the route never opened the gate: ${JSON.stringify(gateStates)}`);
      assert.equal(escapes.length, 0, `an animal escaped or disappeared while leaving: ${JSON.stringify(escapes)}`);
      const occupiedLeaving = await occupiedRoute(subject, tracked, "leaving", route);
      assert.equal(escapes.length, 0, `an animal escaped or disappeared while leaving: ${JSON.stringify(escapes)}`);
      if (crossed.length) {
        return JSON.stringify({ samples, startTick, ticks, gateStates, ...(occupiedLeaving && { leaving: occupiedLeaving }),
          ...await crossingOutcome(subject, tracked, crossed, escapes, watch) });
      }
      if (occupiedLeaving) {
        return JSON.stringify({ samples, startTick, ticks, gateStates,
          leaving: occupiedLeaving });
      }
      assert.equal(await subject.blockIs(gate, "oak_fence_gate", { open: false }), true, "gate was not shut after leaving");
      watch.begin();
      await afterServerTicks(subject, 200, "animals after the route");
      samples.push(sampleAnimals(subject, tracked, "after the route"));
      assert.equal(watch.opened(), false, "gate opened after the route");
      assert.equal(escapes.length, 0, `an animal escaped or disappeared during the observation: ${JSON.stringify(escapes)}`);
      return JSON.stringify({ samples, startTick, ticks, gateStates, leaving: { status: "completed", gate: "closed", route } });
    } finally {
      watch.stop();
    }
  },
};
