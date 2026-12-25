// The pen notes in memory (kinds `pen`, `pens`): the shape of one pen as stored and its sentence. memory.ts keeps the two
// kinds in its union and the `KnownPen` type; it reads the schema beside its other kinds.
import { z } from "zod";
import type { KnownPen } from "./memory.ts";
import { facing, position } from "./village/memory-note.ts";

const penCensus = z.object({
  seenAt: z.string(),
  changedAt: z.string(),
  animals: z.array(z.object({ name: z.string().min(1), adults: z.number().int().min(0), young: z.number().int().min(0) })),
  gateOpen: z.boolean().nullable(),
  gateMissing: z.number().int().min(0),
  gone: z.number().int().min(0),
});

export const penSchema = z.object({
  state: z.enum(["building", "ready"]),
  box: z.object({ min: position, max: position }),
  gate: position,
  facing,
  size: z.number().int().positive(),
  dimension: z.string().min(1),
  madeAt: z.string(),
  homeDoor: position,
  regionId: z.number().int().optional(),
  animal: z.string().min(1).optional(),
  gates: z.union([z.literal(1), z.literal(2)]).optional(),
  census: penCensus.optional(),
  previous: penCensus.optional(),
  lastBrought: z.object({ animal: z.string().min(1), inside: z.number().int().min(0), lost: z.number().int().min(0), at: z.string() }).optional(),
});

/** One pen as a sentence: its size, its animal when it has one, its gate and whether it is built. */
export function describePen(pen: KnownPen): string {
  const kind = pen.animal === undefined ? "" : `${pen.animal} `;
  return `My size ${pen.size} ${kind}pen, ${pen.gates === 2 ? "two gates from" : "gate"} ${pen.gate.x} ${pen.gate.y} ${pen.gate.z} facing ${pen.facing}, is ${pen.state === "ready" ? "built" : "being built"} (${pen.madeAt}).`;
}
