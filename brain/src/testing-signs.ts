// The fake runtime's sign placement: the sign a succeeding `place_sign` stands in its cell, as the fake world holds it.
import type { Position, SignReading } from "./runtime-client.ts";

/** What a succeeding `place_sign` with a `sign_item` stands: the readings with that cell's sign replaced, and the item it takes from the bag; null when the call names no item. */
export function standingSign(signs: readonly SignReading[], input: Readonly<Record<string, unknown>>): { readonly signs: readonly SignReading[]; readonly item: string } | null {
  const item = typeof input.sign_item === "string" ? input.sign_item : null;
  if (item === null) return null;
  const at: Position = { x: Number(input.x), y: Number(input.y), z: Number(input.z) };
  const lines = [...(input.lines as string[]), "", "", "", ""].slice(0, 4) as [string, string, string, string];
  const others = signs.filter(({ position }) => position.x !== at.x || position.y !== at.y || position.z !== at.z);
  return { item, signs: [...others, { position: at, block: item, known: true, front: lines, back: ["", "", "", ""] }] };
}
