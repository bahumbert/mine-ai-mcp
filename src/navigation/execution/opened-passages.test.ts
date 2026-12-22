import assert from "node:assert/strict";
import test from "node:test";
import { flatWorld, observation } from "../../test-support/navigation.js";
import { MemoryWorld } from "../world/memory-world.js";
import { LeftOpenPassages } from "./left-open-passages.js";
import { OpenedPassages, openPassageAt, type OpenedPassage } from "./opened-passages.js";

function fixture() {
  const world = flatWorld();
  const position = { x: 1, y: 63, z: 0 };
  const setDoor = (open: boolean) => {
    for (const y of [63, 64])
      world.load(
        { ...position, y },
        {
          stateId: open ? 3 : 2,
          traits: { activationGroup: "oak_door", openable: true, open, upperHalf: y === 64 },
        },
      );
  };
  setDoor(false);
  const passages = new OpenedPassages(world, "overworld");
  return { world, position, setDoor, passages };
}

test("a replanned route retains an owned open door until its remaining dependencies are passed", () => {
  const { position, setDoor, passages } = fixture();
  passages.remember(passages.closedAt(position));
  setDoor(true);
  const upper = { ...position, y: position.y + 1 };
  assert.equal(passages.nextToClose(observation(0), [upper]), null);
  const shoulder = { ...observation(0), position: { x: 0.73, y: 63, z: 0.5 } };
  assert.equal(passages.clearanceCell(shoulder, [upper]), null);
  assert.deepEqual(passages.nextToClose(observation(3), [])?.position, position);
});

test("restoration waits for the whole opening to be acknowledged, and stops once it is undone", () => {
  const { world, position, setDoor, passages } = fixture();
  passages.remember(passages.closedAt(position));
  assert.equal(passages.nextToClose(observation(3)), null, "Never toggle a door that still reads closed.");
  assert.match(passages.pending(observation(3))[0]!.observation, /not been confirmed/);

  // One half open is not the door open: toggling now would close the other.
  world.load(
    { ...position, y: 64 },
    { stateId: 3, traits: { activationGroup: "oak_door", openable: true, open: true, upperHalf: true } },
  );
  assert.equal(passages.nextToClose(observation(3)), null);
  assert.match(passages.pending(observation(3))[0]!.observation, /partially confirmed open/);

  setDoor(true);
  assert.deepEqual(passages.nextToClose(observation(3))?.position, position);
  setDoor(false);
  assert.deepEqual(passages.pending(observation(3)), [], "a door that closed itself is no longer owed");
});

test("passage restoration waits for the bot and other bodies to clear both door halves", () => {
  const { position, setDoor, passages } = fixture();
  passages.remember(passages.closedAt(position));
  setDoor(true);
  assert.match(passages.pending(observation(1))[0]!.observation, /bot still occupies/);
  const blocked = {
    ...observation(3),
    entities: new Map([
      [
        42,
        {
          id: 42,
          position: { x: 1.5, y: 64, z: 0.5 },
          width: 0.6,
          height: 1.8,
        },
      ],
    ]),
  };
  assert.equal(passages.nextToClose(blocked), null);
  assert.match(passages.pending(blocked)[0]!.observation, /entity occupies/);
  assert.ok(passages.nextToClose(observation(3)));
});

test("an initially open door is not owned, and a different dimension cannot restore an owned door", () => {
  const { position, setDoor, passages } = fixture();
  setDoor(true);
  assert.equal(passages.closedAt(position), null);
  assert.deepEqual(passages.pending(observation(3)), []);
  setDoor(false);
  passages.remember(passages.closedAt(position));
  setDoor(true);
  assert.ok(passages.nextToClose(observation(3)));
  const elsewhere = { ...observation(3), dimension: "the_nether" };
  assert.equal(passages.nextToClose(elsewhere), null);
  assert.match(passages.pending(elsewhere)[0]!.observation, /changed dimension/);
});

test("adjacent arrival can finish body clearance within its stance without walking out of a doorway cell", () => {
  const { position, setDoor, passages } = fixture();
  passages.remember(passages.closedAt(position));
  setDoor(true);
  const adjacent = { ...observation(0), position: { x: 0.73, y: 63, z: 0.5 } };
  assert.deepEqual(passages.clearanceCell(adjacent), { x: 0, y: 63, z: 0 });
  assert.equal(passages.clearanceCell(observation(1)), null, "Cleanup cannot select a different stance.");
  assert.equal(passages.clearanceCell(observation(0)), null, "A body already clear needs no adjustment.");
});

/** A registry holding one gate, as a run that ended with it open left it. */
function leftOpenWith(passage: OpenedPassage, state: "opening" | "open" = "open", dimension = "overworld"): LeftOpenPassages {
  const registry = new LeftOpenPassages();
  registry.keep([{ passage, dimension, state }]);
  return registry;
}

/** Loads the fixture's door (two halves) into `world`, open or closed. */
function loadDoor(world: MemoryWorld, position: { x: number; y: number; z: number }, open: boolean): void {
  for (const y of [position.y, position.y + 1])
    world.load({ ...position, y }, { stateId: open ? 3 : 2, traits: { activationGroup: "oak_door", openable: true, open, upperHalf: y > position.y } });
}

test("a gate a run left open is inherited: the next run closes it once clear, and owes nothing before", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const passages = new OpenedPassages(world, "overworld", leftOpenWith(gate));
  assert.equal(passages.hasOpened, true);
  assert.equal(passages.clearanceCell(observation(1)), null, "an inherited gate is never centred on");
  assert.equal(passages.nextToClose(observation(1)), null, "the body is still in the doorway");
  assert.deepEqual(passages.pending(observation(1)), [], "an inherited gate is not owed by this run");
  assert.deepEqual(passages.nextToClose(observation(3))?.position, position);
});

test("a run that takes no inherited gate leaves the registry's gate for the next run, and hands back the gate it opened itself", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const inherited = leftOpenWith(gate);
  const quiet = new OpenedPassages(world, "overworld", inherited, false);
  assert.equal(quiet.hasOpened, false, "a run with takes false owes and closes nothing it inherits");
  quiet.handOff(observation(1));
  assert.deepEqual(inherited.take("overworld").map(({ passage }) => passage.position), [position], "the registry keeps the gate for the next run");

  const own = new LeftOpenPassages();
  const opener = new OpenedPassages(world, "overworld", own, false);
  opener.remember(openPassageAt(world, position));
  opener.handOff(observation(1));
  assert.deepEqual(own.take("overworld").map(({ passage }) => passage.position), [position], "a gate the run opened is handed back");
});

test("a registry gate read closed, or held by another block, at construction is dropped, not kept", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  setDoor(false);
  const closed = leftOpenWith(gate);
  assert.equal(new OpenedPassages(world, "overworld", closed).hasOpened, false);
  assert.deepEqual(closed.take("overworld"), []);

  setDoor(true);
  world.load(position, { stateId: 6, traits: { activationGroup: "birch_door", openable: true, open: true } });
  const otherBlock = leftOpenWith(gate);
  assert.equal(new OpenedPassages(world, "overworld", otherBlock).hasOpened, false);
  assert.deepEqual(otherBlock.take("overworld"), []);
});

test("a registry gate whose chunk is not loaded is kept, and inherited once it loads and is clear", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const unloaded = new MemoryWorld();
  const passages = new OpenedPassages(unloaded, "overworld", leftOpenWith(gate));
  assert.equal(passages.hasOpened, true);
  assert.equal(passages.nextToClose(observation(3)), null, "an unloaded doorway is not closed");
  loadDoor(unloaded, position, true);
  assert.deepEqual(passages.nextToClose(observation(3))?.position, position);
});

test("a registry gate of another dimension stays in the registry for a run there", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const registry = leftOpenWith(gate, "open", "the_nether");
  assert.equal(new OpenedPassages(world, "overworld", registry).hasOpened, false);
  assert.equal(registry.take("the_nether").length, 1);
});

test("a run's hand-off keeps a gate still opening, and a gate its body is over once confirmed open", () => {
  const { world, position, setDoor } = fixture();
  const registry = new LeftOpenPassages();
  const run = new OpenedPassages(world, "overworld", registry);
  run.remember(run.closedAt(position));
  setDoor(true);
  run.handOff(observation(1));
  assert.deepEqual(registry.take("overworld").map((kept) => [kept.passage.position, kept.state]), [[position, "opening"]]);

  const later = new OpenedPassages(world, "overworld", registry);
  setDoor(false);
  later.remember(later.closedAt(position));
  setDoor(true);
  later.pending(observation(1));
  later.handOff(observation(1));
  assert.deepEqual(registry.take("overworld").map((kept) => [kept.passage.position, kept.state]), [[position, "open"]]);
});

test("a run's hand-off does not keep a gate closed by then, nor a door that was open from the start", () => {
  const { world, position, setDoor } = fixture();
  const registry = new LeftOpenPassages();
  const run = new OpenedPassages(world, "overworld", registry);
  run.remember(run.closedAt(position));
  setDoor(true);
  setDoor(false);
  run.handOff(observation(1));
  assert.deepEqual(registry.take("overworld"), []);

  setDoor(true);
  run.remember(run.closedAt(position));
  run.handOff(observation(1));
  assert.deepEqual(registry.take("overworld"), [], "an open door was never closedAt, so never remembered");
});

test("a second hand-off changes nothing: the gate kept by the first stays, whatever the world now reads", () => {
  const { world, position, setDoor } = fixture();
  const registry = new LeftOpenPassages();
  const run = new OpenedPassages(world, "overworld", registry);
  run.remember(run.closedAt(position));
  setDoor(true);
  run.handOff(observation(1));
  setDoor(false);
  run.handOff(observation(1));
  assert.equal(registry.take("overworld").length, 1);
});

test("an inherited gate whose cell a remaining step needs is not closed yet", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const passages = new OpenedPassages(world, "overworld", leftOpenWith(gate));
  assert.equal(passages.nextToClose(observation(3), [position]), null);
  assert.deepEqual(passages.nextToClose(observation(3), [])?.position, position);
});

test("forget drops an inherited gate from the run, so nothing closes or owes it", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const passages = new OpenedPassages(world, "overworld", leftOpenWith(gate));
  passages.forget(gate);
  assert.equal(passages.hasOpened, false);
  assert.equal(passages.nextToClose(observation(3)), null);
});

test("inheritedClosed counts a confirmed close of an inherited gate, and an own gate's close does not count", () => {
  const { world, position, setDoor } = fixture();
  const gate = new OpenedPassages(world, "overworld").closedAt(position)!;
  setDoor(true);
  const inherited = new OpenedPassages(world, "overworld", leftOpenWith(gate));
  assert.equal(inherited.inheritedClosed, 0);
  assert.ok(inherited.nextToClose(observation(3)));
  setDoor(false);
  assert.deepEqual(inherited.pending(observation(3)), []);
  assert.equal(inherited.inheritedClosed, 1);
  assert.equal(inherited.hasOpened, false);

  const own = new OpenedPassages(world, "overworld");
  setDoor(false);
  own.remember(own.closedAt(position));
  setDoor(true);
  assert.ok(own.nextToClose(observation(3)));
  setDoor(false);
  own.pending(observation(3));
  assert.equal(own.inheritedClosed, 0);
});

test("openPassageAt: an open gate is one cell, an open door two; a shut, unloaded or plain block is none", () => {
  const { world, position, setDoor } = fixture();
  const gate = { x: 3, y: 63, z: 0 };
  world.load(gate, { stateId: 4, traits: { activationGroup: "oak_fence_gate", openable: true, open: true } });
  assert.deepEqual(openPassageAt(world, gate), { group: "oak_fence_gate:3,63,0", position: gate, cells: [gate] });
  setDoor(true);
  const door = { group: "oak_door:1,63,0", position, cells: [position, { ...position, y: position.y + 1 }] };
  assert.deepEqual(openPassageAt(world, position), door);
  assert.deepEqual(openPassageAt(world, { ...position, y: position.y + 1 }), door, "either half names the door");
  setDoor(false);
  assert.equal(openPassageAt(world, position), null, "a shut door is not an open passage");
  assert.equal(openPassageAt(new MemoryWorld(), position), null, "an unloaded cell is none");
  assert.equal(openPassageAt(world, { x: 0, y: 62, z: 0 }), null, "stone is none");
});
