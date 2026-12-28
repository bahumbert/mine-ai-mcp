// A pen's or farm's `beside` that names its plot by the bot's own area: "#<n>", "#<n> <label>", "#<n> <label> (<box>)", a label,
// a box ("x y z to x y z") or a point ("x y z", or "x z": a pen's only). Which plot the text means is decided here; where a plot may go is `places.ts`.
import { insideColumns, sameOwner } from "../../../src/world/plots.ts";
import { oneLine } from "../condition.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { saidText } from "../said-text.ts";
import { sameCentre, type Plot } from "./plots.ts";

type Box = { readonly min: Position; readonly max: Position };

const RECTANGLE = /^(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)\s+to\s+(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)$/;
const POINT = /^(-?\d+)[ ,]+(-?\d+)(?:[ ,]+(-?\d+))?$/;
/** A position as a farm step's `beside` gives it: "x z" or "x y z" (the y is read from the bot's own position). */
export const POSITION = /^(-?\d+)[ ,]+(?:-?\d+[ ,]+)?(-?\d+)$/u;
const NUMBERED_BOXED = /^#(\d+)\s+(.+?)\s*\(([^()]*)\)$/;
const NUMBERED = /^#(\d+)(?:\s+(.+))?$/;

/** Whether a `beside` is a position ("x z" or "x y z"), not a plot's name, number or label. */
export function isPosition(beside: string): boolean {
  return POSITION.test(beside);
}

/** The one own area whose number is `id`, or none. */
function ownById(own: readonly ProtectedArea[], id: number): readonly ProtectedArea[] {
  return own.filter((area) => area.regionId === id);
}

/** Parses a box from text, or undefined when the text is not one. */
function rectangleOf(text: string): Box | undefined {
  const m = RECTANGLE.exec(text);
  if (m === null) return undefined;
  const [, x1, y1, z1, x2, y2, z2] = m.map(Number) as [number, number, number, number, number, number, number];
  return {
    min: { x: Math.min(x1, x2), y: Math.min(y1, y2), z: Math.min(z1, z2) },
    max: { x: Math.max(x1, x2), y: Math.max(y1, y2), z: Math.max(z1, z2) },
  };
}

/** The boxes the text names, among the bot's own areas (a point is a box of one column). */
function boxesSaid(text: string, own: readonly ProtectedArea[]): readonly Box[] {
  const rectangle = rectangleOf(text);
  if (rectangle !== undefined) return [rectangle];
  const point = POINT.exec(text);
  if (point !== null) {
    const [x, y, z] = point[3] === undefined ? [Number(point[1]), 0, Number(point[2])] : [Number(point[1]), Number(point[2]), Number(point[3])];
    return [{ min: { x, y, z }, max: { x, y, z } }];
  }
  const boxed = NUMBERED_BOXED.exec(text);
  const drawn = boxed === null ? undefined : rectangleOf(boxed[3].trim());
  if (boxed !== null && drawn !== undefined) {
    const id = Number(boxed[1]);
    const label = boxed[2].trim().toLowerCase();
    return ownById(own, id).filter((area) => labelSaid(area, label) && sameBox(area, drawn));
  }
  const numbered = NUMBERED.exec(text);
  if (numbered !== null) {
    const id = Number(numbered[1]);
    const label = numbered[2]?.trim().toLowerCase();
    return ownById(own, id).filter((area) => label === undefined || labelSaid(area, label));
  }
  return own.filter((area) => labelSaid(area, text));
}

/**
 * Whether the text's label (lower-cased) is an area's label as the bot wrote it (one line) or as the prompt prints it
 * (`saidText`, quoted and cut): the model copies either form.
 */
function labelSaid(area: ProtectedArea, label: string): boolean {
  return label === oneLine(area.label).toLowerCase() || label === saidText(area.label, 80).toLowerCase();
}

/** Whether an area's box is exactly `box` (both corners); an undefined box matches nothing. */
function sameBox(area: ProtectedArea, box: Box | undefined): boolean {
  if (box === undefined) return false;
  return sameCentre(area.min, box.min) && sameCentre(area.max, box.max);
}

/**
 * The one plot of `land` the text names through the bot's own areas (`holder` unset, owner `self`): the plot whose columns
 * hold a box the text gives; undefined when no plot or two different plots answer.
 */
export function plotSaid(land: readonly Plot[], areas: readonly ProtectedArea[], self: string, text: string): Plot | undefined {
  const own = areas.filter((area) => area.holder === undefined && sameOwner(area.owner, self));
  const boxes = boxesSaid(text.trim().toLowerCase(), own);
  const plots = land.filter((plot) => boxes.some((box) => insideColumns(box, plot)));
  return plots.length === 1 ? plots[0] : undefined;
}
