// What the runtime's pickup counter lets a trade be credited: the status field, the cap per item and what has been spent of it.
import assert from "node:assert/strict";
import test from "node:test";
import { parseStatus } from "../runtime-status.ts";
import { PickupAllowance } from "./pickup-allowance.ts";

const picked = (items: Record<string, number>, over: { session?: string; complete?: boolean } = {}) => ({ pickedUp: { session: over.session ?? "s1", complete: over.complete ?? true, items } });
const planks = (count: number) => [{ item: "oak_planks", count }];

test("the status carries what was picked up; a runtime that sends none leaves it unset", () => {
  const reply = (situation: object) => ({ result: { situation: { position: { x: 0, y: 64, z: 0 }, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] }, ...situation } } });
  assert.deepEqual(parseStatus(reply(picked({ bread: 3 }))).pickedUp, { session: "s1", complete: true, items: { bread: 3 } });
  assert.equal("pickedUp" in parseStatus(reply({})), false);
});

test("no more of an item than was picked up, less what was spent; an item never picked up gets none", () => {
  const allowance = new PickupAllowance();
  allowance.read(picked({ oak_planks: 8 }));
  assert.deepEqual(allowance.cap([...planks(12), { item: "bread", count: 2 }]), planks(8));
  allowance.spend(planks(5));
  assert.deepEqual(allowance.cap(planks(8)), planks(3));
});

test("no cap with no field, an incomplete count, or another connection than the first seen", () => {
  for (const [name, snapshot] of [["no field", {}], ["incomplete", picked({}, { complete: false })]] as const) {
    const allowance = new PickupAllowance();
    allowance.read(snapshot);
    assert.deepEqual(allowance.cap(planks(4)), planks(4), name);
  }
  const later = new PickupAllowance();
  later.read(picked({}));
  later.read(picked({}, { session: "s2" }));
  assert.deepEqual(later.cap(planks(4)), planks(4), "new connection");
  later.read(picked({}));
  assert.deepEqual(later.cap(planks(4)), [], "the first connection again");
});

test("what was spent under no cap counts once there is one, and never goes below none", () => {
  const allowance = new PickupAllowance();
  allowance.read({});
  allowance.spend(planks(8));
  allowance.read(picked({ oak_planks: 4 }));
  assert.deepEqual(allowance.cap(planks(2)), []);
  allowance.read(picked({ oak_planks: 10 }));
  assert.deepEqual(allowance.cap(planks(8)), planks(2));
});
