// Pure witnesses of the gate-shut scene (`pen-gate-shut.ts`): no bot, no server, only numbers and the journal's records.
import type { PenPlan } from "../../../brain/src/building/pen.ts";

export interface Cell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Body extends Cell {
  readonly width: number;
  readonly height: number;
}

export type CowPlace = "in the gate cell" | "inside" | "outside";

/** Whether a body (feet at x, y, z) reaches into a block cell: the rule of `contract/checks/gate-open-shut.ts` `overlapsGate`. */
export function overlapsCell(body: Body, cell: Cell): boolean {
  const { x, y, z } = body;
  return x + body.width / 2 > cell.x && x - body.width / 2 < cell.x + 1 &&
    z + body.width / 2 > cell.z && z - body.width / 2 < cell.z + 1 &&
    y + body.height > cell.y && y < cell.y + 1.5;
}

/** Where an animal's centre stands against the pen: a gate's cell (either of a two-gate pen), the inside of the pen, or neither. */
export function cowPlace(cow: { readonly x: number; readonly z: number }, plan: Pick<PenPlan, "gates" | "inside">): CowPlace {
  const { min, max } = plan.inside;
  const column = Math.floor(cow.x);
  const row = Math.floor(cow.z);
  if (plan.gates.some((gate) => column === gate.x && row === gate.z)) return "in the gate cell";
  if (column >= min.x && column <= max.x && row >= min.z && row <= max.z) return "inside";
  return "outside";
}

/** The journal's step record of `skill` that finished `done`, or undefined when there is none. */
export function stepOf<T extends { readonly kind: string; readonly input?: unknown; readonly outcome?: unknown }>(events: readonly T[], skill: string): T | undefined {
  return events.find((event) => event.kind === "step" && event.outcome === "done" &&
    typeof event.input === "object" && event.input !== null && Reflect.get(event.input, "skill") === skill);
}
