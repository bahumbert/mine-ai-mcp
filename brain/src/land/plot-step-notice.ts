// plot-step-notice: a farm step the code already knows will not do what a player expects goes back once, with the facts and
// the steps that exist, before it runs (plan 2026-12-22-one-farm-per-order a2 Task a2-3). The model keeps the choice: the
// same notice is given once, and the step sent again runs. A pen step gets no plot notice (plan a3 Task a3-1). No order is
// read here.
import type { Step } from "../actions.ts";
import { KNOWN_FARMS } from "../agent/agent-memory.ts";
import { farmsInReach } from "../farming/farm-skill.ts";
import { FARM_WORKS, farmsOnWorked, isPosition, namedFarm } from "../farming/farm-take-up.ts";
import type { KnownFarm } from "../memory.ts";
import type { WorkInput } from "../mind.ts";
import { SendBack } from "../model-ask.ts";
import { cellText } from "../skills/pen-note.ts";
import { saidText } from "../said-text.ts";
import { farmLand, type LandPlot } from "./farm-land.ts";
import { besideSaid, namesPlot, plotName, readWish } from "./places.ts";
import { horizontal, landOutOfReach, sameCentre, sameDimension } from "./plots.ts";
import { insideColumns } from "../../../src/world/plots.ts";
import { houseForPartnerNotice } from "../village/move-owner.ts";

type FarmStep = Extract<Step, { skill: "farm" }>;

/** The land a farm step is read against, with the farms noted in its dimension. */
interface Land {
  readonly input: WorkInput;
  readonly plots: readonly LandPlot[];
  readonly farms: readonly KnownFarm[];
}

/** The send-back `step` gets before it runs, or null: it does what it says. A `build` for the partner is told what its house is (plan 2026-12-23-collab-s1-move-in Task 9p). */
export function plotStepNotice(step: Step, input: WorkInput): SendBack | null {
  if (step.skill === "build") return houseForPartnerNotice(step, input);
  return step.skill === "farm" ? farmNotice(step, input) : null;
}

/** The key a notice is given once by: the centres of the plots it names, in sorted order (never region ids), so it is told again when that land changes. */
const landKey = (plots: readonly LandPlot[]): string => plots.map((plot) => `${plot.centre.x} ${plot.centre.y} ${plot.centre.z}`).sort().join(" | ");

function farmNotice(step: FarmStep, input: WorkInput): SendBack | null {
  const { position, dimension } = input.snapshot;
  // The land a farm works (after a move, the new door's): a farm left on the old land is no farm of this one.
  const home = input.home ?? null;
  const plots = farmLand(input.areas, input.persona.username, dimension, home, position);
  if (plots.length === 0) return null;
  const land: Land = { input, plots, farms: farmsOnWorked(input.farms ?? [], input.areas, input.persona.username, dimension, home) };
  return besideUnknown(step, land) ?? newFarmAsked(step, land);
}

/** A plot with its name, and for a farm plot its noted crop and how far it is. */
function plotEntry(plot: LandPlot, { input, plots, farms }: Land): string {
  const name = plotName(plot, plots);
  if (plot.kind !== "farm") return name;
  const crop = farms.find((farm) => sameCentre(farm.centre, plot.centre))?.crop;
  const away = `${Math.round(horizontal(plot.centre, input.snapshot.position))} blocks away`;
  return `${name} (${crop === undefined ? away : `${crop}, ${away}`})`;
}

/** The farm named by `beside`, as the farm step resolves it. */
const farmAt = (beside: string, { input }: Land) => namedFarm({ self: input.persona.username, farms: input.farms, home: () => input.home ?? null }, input.areas, input.snapshot, beside);

const noted = (plot: LandPlot, { farms }: Land): boolean => farms.some((farm) => sameCentre(farm.centre, plot.centre));

/** The bot's own plot (a member's bare plot is none of its farm to take up or tend). */
const mine = (plot: LandPlot): boolean => plot.member === undefined;

/** The most farms kept stand on the land: the farm step makes none and takes none up (its own plots' notes, as `keptFarmsText` counts). A note whose ground is gone does not count there, so the words say "while all stand". */
const isFull = (land: Land): boolean => land.farms.filter((farm) => land.plots.some((plot) => insideColumns({ min: farm.centre, max: farm.centre }, plot) && mine(plot))).length >= KNOWN_FARMS;

const noFifth = `no fifth is made while all ${KNOWN_FARMS} stand`;

/** What a bare farm step does from here, and the plot it does it to. */
function bareStep(land: Land): { readonly does: string; readonly plot: LandPlot | undefined } {
  const { position, dimension } = land.input.snapshot;
  const near = farmsInReach(land.farms, position, dimension)[0];
  if (near !== undefined) {
    const plot = land.plots.find((candidate) => sameCentre(candidate.centre, near.centre));
    return { does: `tends ${plot === undefined ? `your farm around ${cellText(near.centre)}` : plotName(plot, land.plots)}`, plot };
  }
  const unnoted = land.plots.find((plot) => plot.kind === "farm" && !noted(plot, land) && mine(plot));
  if (unnoted !== undefined && !isFull(land)) return { does: `takes up ${plotName(unnoted, land.plots)}`, plot: unnoted };
  const theirs = memberFarm(land);
  return { does: theirs === undefined ? "asks for a new farm" : `tends ${plotName(theirs, land.plots)} if it is planted, else asks for a new farm`, plot: theirs };
}

/** The member's farm plot with no note a bare step tends when it is planted (the notice reads no ground); none at the most farms kept. */
const memberFarm = (land: Land): LandPlot | undefined => (isFull(land) ? undefined : land.plots.find((plot) => plot.kind === "farm" && !noted(plot, land) && !mine(plot)));

/** No farm kept and no farm plot on the land, the bot's own or a member's: its first farm, which the step finds the place of itself (plan 2026-12-27-fix-building-places Task 5). */
const noFarmYet = (land: Land): boolean => (land.input.farms ?? []).length === 0 && land.plots.every((plot) => plot.kind !== "farm");

/** A `beside` that names no plot of the land and no farm. */
function besideUnknown(step: FarmStep, land: Land): SendBack | null {
  const { beside } = step;
  // A side or a place in the room line's words is read as that side or place, never an unknown name.
  if (beside === undefined || readWish(land.plots, step) !== step || land.plots.some((plot) => namesPlot(plot, land.plots, beside))) return null;
  // A "#<n>", label or box of the bot's own pen or home names that plot, as the farm step reads it (`besideSaid`): never unknown.
  const { input } = land;
  const here = input.areas.filter((area) => sameDimension(area, input.snapshot.dimension));
  if (besideSaid("farm", step, land.plots, here, input.persona.username).beside !== beside) return null;
  if (isPosition(beside) && farmAt(beside, land) !== null) return null;
  // The farm step refuses this itself, with its own words.
  if (landOutOfReach(land.plots, land.input.snapshot, FARM_WORKS) !== null) return null;
  const has = land.plots.map((plot) => plotEntry(plot, land)).join(", ");
  const sent = JSON.stringify({ skill: "farm", crop: step.crop ?? "<item to plant>" });
  const key = `beside-unknown ${landKey(land.plots)}`;
  if (noFarmYet(land)) return new SendBack(`${saidText(beside, 96)} names nothing on your land, which has: ${has}. You have no farm yet: send ${sent} alone, with no "beside" and no "side"; the step finds the place, walks there and levels it`, "beside-unknown-no-farm", key);
  const bare = bareStep(land);
  const fresh = isFull(land) ? `You keep ${KNOWN_FARMS}, the most: ${noFifth}` : 'For a new farm, send "beside" and "side" of a place of the room line';
  const other = land.plots.some((plot) => plot.kind === "farm" && plot !== bare.plot) ? '; another farm is tended by its name as "beside"' : "";
  return new SendBack(`${saidText(beside, 96)} names nothing on your land, which has: ${has}. From here, a bare ${sent}, with no "beside" and no "side", ${bare.does}. ${fresh}${other}`, "beside-unknown", key);
}

/** Whether `step` tends no farm and takes up no plot: it asks for a new one. */
function asksNewFarm(step: FarmStep, land: Land, held: readonly LandPlot[]): boolean {
  const { beside, side } = readWish(land.plots, step);
  const { position, dimension } = land.input.snapshot;
  if (beside === undefined) {
    if (side !== undefined) return true;
    // A bare step tends a farm in reach, and takes up a farm plot with no note.
    return farmsInReach(land.farms, position, dimension).length === 0 && held.every((plot) => land.farms.some((farm) => sameCentre(farm.centre, plot.centre)));
  }
  // With a side, a position is refused as the farm it is, and a name is a new farm's place.
  if (side !== undefined) return !isPosition(beside);
  return farmAt(beside, land) === null;
}

/** A new farm asked while the bot holds farm plots. */
function newFarmAsked(step: FarmStep, land: Land): SendBack | null {
  const { snapshot, farms } = land.input;
  // The farm plots the bot holds: its own, and a member's with a note (a member's bare plot is neither taken up nor tended).
  const held = land.plots.filter((plot) => plot.kind === "farm" && (mine(plot) || noted(plot, land)));
  if (farms === undefined || step.crop === undefined || held.length === 0 || !asksNewFarm(step, land, held)) return null;
  // The farm step refuses this itself, with its own words.
  if (landOutOfReach(land.plots, snapshot, FARM_WORKS) !== null) return null;
  // At the limit the farm step refuses a fifth too, but says nothing of an order already met: told here, with no way to
  // send it for a new one.
  const full = isFull(land);
  const distance = (plot: LandPlot) => horizontal(plot.centre, snapshot.position);
  // A noted farm is named: a plot with no note is taken up, not tended, and refused at the limit.
  const tended = held.filter((plot) => noted(plot, land));
  const nearest = (tended.length > 0 ? tended : held).reduce((best, plot) => (distance(plot) < distance(best) ? plot : best));
  // A plot with no note has no crop to plant from: the step that takes it up says one.
  const tend = JSON.stringify({ skill: "farm", ...(tended.length === 0 && { crop: step.crop }), beside: plotName(nearest, land.plots) });
  const list = held.map((plot) => plotEntry(plot, land)).join(", ");
  // A bare step may tend a member's planted farm instead.
  const theirs = step.beside === undefined && step.side === undefined ? memberFarm(land) : undefined;
  const orTends = theirs === undefined ? "" : ` As sent, it tends ${plotName(theirs, land.plots)} instead if it is planted.`;
  const asked = full ? ` and you keep ${KNOWN_FARMS}, the most: ${noFifth}` : ", not one you have";
  const again = full ? "" : "; for a new farm, send the same step again";
  return new SendBack(`this farm step asks for a new farm${asked}: ${list}.${orTends} To tend one, send ${tend} with no "side"; if your objective is already met, answer done${again}`, "farm-new", `farm-new ${landKey(held)}`);
}

/** Forgets the "asks for a new farm" notices in `sent`, so the next new farm asked is told again (a farm step not done ends here). */
export function forgetFarmNotice(sent: Set<string>): void {
  for (const key of [...sent]) if (key.startsWith("farm-new ")) sent.delete(key);
}
