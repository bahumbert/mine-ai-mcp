/** The fatal-drop line of an escape prints its health the way the status text rounds it. */
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationResult } from "../../navigation/index.js";
import { describeHeldDrop, describeRefusedDrop } from "./describe-escape.js";

/** A held drop of `damage` at `health`, with the danger line `criticalHealth` and the request's sent number, if any. */
function held(damage: number, health: number, criticalHealth: number, takeable: boolean, acceptedDamage?: number) {
  return { blocks: 6, damage, health, criticalHealth, takeable, carried: "No block carried to build with.", at: { x: 0, y: 69, z: 0 }, ...(acceptedDamage !== undefined && { acceptedDamage }) };
}

/** A stopped escape whose only drop is 34 health down, so the drop is fatal at any health under 34. */
function stoppedAt(health: number): Extract<NavigationResult, { status: "stopped" }> {
  return { status: "stopped", refusedDrop: { blocks: 37, damage: 34, landing: { x: 1, y: 26, z: 0 }, into: "ground" }, health, criticalHealth: 6 } as Extract<NavigationResult, { status: "stopped" }>;
}

test("a fatal drop prints a float32 health rounded to one decimal, as the status text does", () => {
  assert.match(describeRefusedDrop(stoppedAt(18.600000381469727)), /\(fatal: you have 18\.6\)\.$/u);
});

test("a fatal drop prints a whole health unchanged", () => {
  assert.match(describeRefusedDrop(stoppedAt(18)), /\(fatal: you have 18\)\.$/u);
});

test("a held drop whose damage equals the health is fatal, and says it will not be taken", () => {
  const line = describeHeldDrop(held(7, 7, 6, false));
  assert.match(line, /\(fatal: you have 7\); it will not be taken\. No block carried/u);
  assert.doesNotMatch(line, /accept_fall_damage/u);
});

test("a held drop one short of the health is not fatal: it reaches the danger line instead", () => {
  assert.match(describeHeldDrop(held(6, 7, 6, false)), /\(your danger line is 6 and you have 7\); it will not be taken\./u);
});

test("a held drop that may be taken names the number to send", () => {
  assert.match(describeHeldDrop(held(3, 20, 6, true)), /The same request with `accept_fall_damage: 3` takes it\./u);
});

test("a held drop sent the number that covers it, not taken: the text does not promise the take", () => {
  const line = describeHeldDrop(held(3, 20, 6, true, 3));
  assert.match(line, /The walk was sent `accept_fall_damage: 3` and did not take it\./u);
  assert.doesNotMatch(line, /The same request/u);
});

test("a held drop sent a number short of its damage is still named as taken with the damage", () => {
  assert.match(describeHeldDrop(held(3, 20, 6, true, 2)), /The same request with `accept_fall_damage: 3` takes it\./u);
});
