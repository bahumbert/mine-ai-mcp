// Pure witnesses of the pen scenes (`pen-gate-shut.ts`): no bot, no server, only numbers, block names, the protected
// areas and the journal's records.
import { FACING_VECTOR } from "../../../brain/src/building/blueprint.ts";
import type { PenPlan } from "../../../brain/src/building/pen.ts";
import { insideColumns } from "../../../brain/src/land/plots.ts";
import type { ProtectedArea } from "../../../brain/src/runtime-client.ts";
import { PLOT_CONTACT, sharedSide } from "../../../src/world/plots.ts";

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

/** The blocks that are the ground of the pen scenes' flat world. */
const GROUND: ReadonlySet<string> = new Set(["grass_block", "dirt"]);

type Name = (cell: Cell) => string | undefined;

/**
 * Whether every gate is in the ring side facing `home` seen from the pen's middle, on the larger axis. No diagonal case: a
 * pen plot touching the home's lies 18 blocks off on one axis and 14 at most on the other.
 */
function gatesFace(plan: Pick<PenPlan, "box" | "gates">, home: Cell): boolean {
  const { min, max } = plan.box;
  const away = { x: home.x - (min.x + max.x) / 2, z: home.z - (min.z + max.z) / 2 };
  const axis = Math.abs(away.x) > Math.abs(away.z) ? "x" : "z";
  return plan.gates.every((gate) => gate[axis] === (away[axis] > 0 ? max[axis] : min[axis]));
}

/**
 * The pen's land after its build: one home plot, one pen plot touching it in the same land, the pen's fence box reserved in
 * that land inside the pen plot, and both gates on the side of the home. The first fault in words, or null.
 */
export function penPlotFault(areas: readonly ProtectedArea[], plan: Pick<PenPlan, "box" | "gates">): string | null {
  const homes = areas.filter((area) => area.plot?.kind === "home");
  const pens = areas.filter((area) => area.plot?.kind === "pen");
  const [home, pen] = [homes[0], pens[0]];
  if (home?.plot === undefined || pen === undefined || homes.length !== 1 || pens.length !== 1) return `${homes.length} home plots and ${pens.length} pen plots, not one of each`;
  const land = home.landId ?? home.regionId;
  const at = `pen plot ${JSON.stringify([pen.min, pen.max])}`;
  if (sharedSide(pen, home) < PLOT_CONTACT) return `the ${at} does not touch the home plot`;
  if (pen.landId !== land) return `the ${at} is not in the home's land`;
  const corner = JSON.stringify(plan.box);
  const fences = areas.find((area) => area.plot === undefined && area.landId === land && JSON.stringify({ min: area.min, max: area.max }) === corner);
  if (fences === undefined) return `no region holds the fence box ${corner} in the home's land`;
  if (!insideColumns(fences, pen) || fences.min.y < pen.min.y || fences.max.y > pen.max.y) return `the fence box ${corner} is outside the ${at}`;
  return gatesFace(plan, home.plot.centre) ? null : `the gates ${JSON.stringify(plan.gates)} are not on the side of the home`;
}

/**
 * The cells of a pen's ground that are not flat, each as `x y z name`: no ground one row under a column of the pen's box or
 * of a gate's outside cell, or something standing on that row (or at head height outside a gate). A built pen's ring holds
 * its fences, so `built` leaves the ring's own row out.
 */
export function unevenCells(plan: PenPlan, nameAt: Name, built: boolean): string[] {
  const row = plan.gate.y;
  const ring = new Set(plan.ring.map(({ x, z }) => `${x},${z}`));
  const faults: string[] = [];
  const check = (cell: Cell, fits: (name: string) => boolean): void => {
    const name = nameAt(cell);
    if (name === undefined || !fits(name)) faults.push(`${cell.x} ${cell.y} ${cell.z} ${name ?? "not loaded"}`);
  };
  const ground = (name: string): boolean => GROUND.has(name);
  const free = (name: string): boolean => name === "air";
  for (let x = plan.box.min.x; x <= plan.box.max.x; x += 1) {
    for (let z = plan.box.min.z; z <= plan.box.max.z; z += 1) {
      check({ x, y: row - 1, z }, ground);
      if (!built || !ring.has(`${x},${z}`)) check({ x, y: row, z }, free);
    }
  }
  const [dx, dz] = FACING_VECTOR[plan.facing];
  for (const gate of plan.gates) {
    const outside = { x: gate.x - dx, y: row, z: gate.z - dz };
    check({ ...outside, y: row - 1 }, ground);
    check(outside, free);
    check({ ...outside, y: row + 1 }, free);
  }
  return faults;
}

/** The blocks of `before` that read another name now and lie outside the columns of `box`, each as `x y z was to is`. */
export function changedOutside(before: readonly (Cell & { readonly name: string })[], nameAt: Name, box: { readonly min: Cell; readonly max: Cell }): string[] {
  return before
    .filter((cell) => !insideColumns({ min: cell, max: cell }, box))
    .flatMap((cell) => {
      const now = nameAt(cell);
      return now === cell.name ? [] : [`${cell.x} ${cell.y} ${cell.z} ${cell.name} to ${now ?? "not loaded"}`];
    });
}

/** The journal's step record of `skill` that finished `done`, or undefined when there is none. */
export function stepOf<T extends { readonly kind: string; readonly input?: unknown; readonly outcome?: unknown }>(events: readonly T[], skill: string): T | undefined {
  return events.find((event) => event.kind === "step" && event.outcome === "done" &&
    typeof event.input === "object" && event.input !== null && Reflect.get(event.input, "skill") === skill);
}
