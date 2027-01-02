/** The fatal-drop line of an escape prints its health the way the status text rounds it. */
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationResult } from "../../navigation/index.js";
import { describeBesideLava, describeHeldDrop, describeRefusedDrop } from "./describe-escape.js";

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

test("the walk's lava line counts one step in the singular", () => {
  assert.match(describeBesideLava({ steps: 1, damage: 19 }), /\(1 step\):/);
  assert.match(describeBesideLava({ steps: 2, damage: 19 }), /\(2 steps\):/);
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

/** A held jump over a fall of `blocks`, or over lava, its walk held at the place unless `walkHeld` is false. */
function jump(kind: "fall" | "lava", blocks: number, walkHeld = true, acceptedDamage?: number) {
  return { ...held(6, 3, 8, true, acceptedDamage), blocks, risk: { kind, landing: { x: 3, y: 69, z: 0 }, ...(walkHeld && { held: true as const }) } };
}

test("a held jump is told as a fall, lava or beside lava, held here or further on, and with the number only while it was not sent", () => {
  const rows: readonly [ReturnType<typeof jump>, RegExp][] = [
    [jump("fall", 8), /^- Held here: the only way on is a jump over a fall of 8 blocks at 3 69 0, about 6 health if missed \(you have 3\)\. The same request with `accept_fall_damage: 6` takes it\. No block carried to build with\.$/u],
    [jump("fall", 8, false), /^- The only way on is a jump over a fall of 8 blocks at 3 69 0/u],
    [jump("lava", 3), /the only way on is a jump over lava at 3 69 0, about 6 health if missed/u],
    [jump("lava", 0), /the only way on is a jump beside lava at 3 69 0/u],
    [jump("fall", 8, true, 6), /\(you have 3\)\. The walk was sent `accept_fall_damage: 6` and did not take it\. No block carried/u],
  ];
  for (const [held, line] of rows) assert.match(describeHeldDrop(held), line);
});

test("a jump past the reach of one search names where to go first, whatever number was sent", () => {
  for (const sent of [undefined, 6]) {
    const far = jump("fall", 8, true, sent);
    const line = describeHeldDrop({ ...far, risk: { ...far.risk, goFirst: true } });
    assert.match(line, /^- Held here: the only way found goes over a jump over a fall of 8 blocks at 3 69 0, about 6 health if missed \(you have 3\)\. Go to 3 69 0 first with `accept_fall_damage: 6`: that request can take it\. No block carried/u);
    assert.doesNotMatch(line, /The same request|did not take it/u);
  }
});

test("a step down is no jump, and a fall that lava makes dearer names both", () => {
  const rows: readonly [ReturnType<typeof jump>, Record<string, unknown>, RegExp][] = [
    [jump("fall", 4), { stepDown: 2 }, /the only way on is a step down of 2 blocks with a fall of 4 past it at 3 69 0/u],
    [jump("fall", 8), { orLava: true }, /the only way on is a jump over a fall of 8 blocks or into lava at 3 69 0/u],
    [jump("fall", 4), { stepDown: 1, orLava: true }, /a step down of 1 block with a fall of 4 past it or into lava at/u],
    [jump("lava", 0), { stepDown: 2 }, /a step down of 2 blocks beside lava at/u],
    [jump("lava", 3), { stepDown: 2 }, /a step down of 2 blocks over lava at/u],
    [jump("fall", 4), { stepDown: 0 }, /a step beside a fall of 4 blocks at/u],
    [jump("lava", 0), { stepDown: 0 }, /a step beside lava at/u],
  ];
  for (const [held, how, line] of rows) assert.match(describeHeldDrop({ ...held, risk: { ...held.risk, ...how } }), line);
});
