// The shut-in of a small home (spec 2026-12-24-small-homes D2a): the doorway is shut from inside, a bed is slept in at
// bedtime, the room and the walls are watched until day, and the doorway is dug open when day comes. A home with its
// door hung is stayed in behind that door: nothing is placed or dug (plan 2026-12-25-vg1-homes T1a, `home-door-stay.ts`).
import { isAir } from "../../../src/world/block-classification.ts";
import { DIG_ROLE, freeBedPairs, type Blueprint, type Facing } from "../building/blueprint.ts";
import { planTemplate, siteAt } from "../building/plan.ts";
import { isOverDoor } from "../building/small-home.ts";
import { templateOfHouse, type Template } from "../building/templates.ts";
import { hideHealsNothing } from "../skills/dig-shelter.ts";
import { carriesFamily } from "../inventory-room.ts";
import type { KnownPlace } from "../mind.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { sameCell } from "../skills/structure-audit.ts";
import { sleepMs } from "../wall-timers.ts";
import { isAnswer, nightOf } from "./bed-shelter.ts";
import { clockOf, endCauseWords } from "./dig-in.ts";
import { bedRetry, MOB_REFUSAL_CODE, SECOND_TRY, type MobRefusal, type RetryTally } from "./bed-retry.ts";
import { cellOf, MAX_RESUMES, stopped, timingsOf } from "./flow-basics.ts";
import { doorwayNeeds, digDoorwayCells, failed, inRoom, NEXT_WALK_OPENS, openDoorway, plainDig, plainStep, resumed, taken, walkTo, breachSteps, type ShutContext } from "./home-doorway.ts";
import { type DoorStay, endBehindDoor, walkBehindDoor, watchBehindDoor } from "./home-door-stay.ts";
import { homeOccupant, hungHomeRefusal, isShut, plainDigStep, readDoorway, readHome, type DoorwayCell, type HomeRead } from "./home-shut.ts";
import { isBusy, retryBusy, withResumes, type ShelterAct, type ShelterContext } from "./resume.ts";

export interface HomeShelter {
  readonly template: Template;
  readonly house: NonNullable<KnownPlace["house"]>;
}

/** The cells of a small home the shut-in reads and sets, from its template's plan with the door open. */
export interface HomeLayout {
  /** The doorway's two cells, lower first: on the door's column, at the door's height and one above. */
  readonly doorway: readonly [Position, Position];
  /** The room's dug cells, the doorway excluded; `inner` is among them. */
  readonly room: readonly Position[];
  /** The room cell beside the door: where she stands to shut the doorway from inside. */
  readonly inner: Position;
  /** The cell on the far side of the door, at the door's height: where she stands to dig it open from outside. */
  readonly outer: Position;
  /** The planned cells that are not dug (walls, floor, roof): a watch reads them, and one that is air is a breach. */
  readonly walls: readonly Position[];
  /** The home's template, for the build step that fills a breach. */
  readonly template: string;
  /** The template's plan as the room lies in the world: what the bed's pairs are read by. */
  readonly blueprint: Blueprint;
  readonly door: Position;
  readonly facing: Facing;
}

/** What the night has seen so far: the interruptions, and what the bed answered. */
export interface HomeNight {
  readonly causes: string[];
  /** A `sleep` answered: no other call is sent. */
  answered: boolean;
  /** The words of an answer that was no morning. */
  unslept: string | null;
  /** A `sleep` answered with a morning: the night was slept in her bed, and the end says so. */
  slept: boolean;
  /** A `sleep` refused for mobs, with no later call answered or cut: `answered` stays false. */
  mobRefusal: MobRefusal | null;
  readonly retries: RetryTally;
  /** The morning came from a `sleep` sent again after such a refusal. */
  secondTry: boolean;
}

/** How far about the doorway dropped blocks are picked up: a dug block drops in or beside its cell (estimate). */
const DROP_RADIUS = 3;
const HOME_WHY = "Shut myself in my small home for the night.";
/** The refusal of a home step by day without minutes: the wait is named, as the plain step names its own. */
export const HOME_NO_NIGHT = 'no night here: shutting myself in my small home by day needs minutes: {"skill":"dig_shelter","home":true,"minutes":<1-15>}.';

/** A plan cell's place alone: the body's tools refuse a field they do not know. */
const placeOf = ({ x, y, z }: Position): Position => ({ x, y, z });
const words = (count: number) => `${count} full ${count === 1 ? "block" : "blocks"}`;

/** The layout of the house as its template plans it with the door open: null when no room cell lies beside the door. */
export function homeLayout(home: HomeShelter): HomeLayout | null {
  const { door, facing, materials, shapes, plainRoles } = home.house;
  const site = siteAt(door, null, facing);
  const plan = planTemplate(home.template, site, materials, shapes ?? {}, plainRoles ?? [], { door: false, sign: false });
  const dug = plan.cells.filter((cell) => cell.role === DIG_ROLE && cell.y >= site.door.y && cell.y <= site.door.y + 1).map(placeOf);
  const onColumn = (cell: Position) => cell.x === site.door.x && cell.z === site.door.z;
  const doorway = dug.filter(onColumn).sort((a, b) => a.y - b.y);
  const room = dug.filter((cell) => !onColumn(cell));
  const inner = room.find((cell) => cell.y === site.door.y && Math.abs(cell.x - site.door.x) + Math.abs(cell.z - site.door.z) === 1);
  if (doorway.length !== 2 || inner === undefined) return null;
  const outer = { x: 2 * site.door.x - inner.x, y: site.door.y, z: 2 * site.door.z - inner.z };
  // Not the cell over the door: a home without it is closed all the same, and is not to be read as open.
  const walls = plan.cells.filter((cell) => cell.role !== DIG_ROLE && !isOverDoor(cell, site.door)).map(placeOf);
  return { doorway: [doorway[0]!, doorway[1]!], room, inner, outer, walls, template: home.template.id, blueprint: home.template.blueprint, door: site.door, facing: site.facing };
}

/** A house's layout from its record: a starter house whose template is known (`templates`, else the built-in ones); else null. */
export function layoutOfHouse(house: HomeShelter["house"], templates?: ReadonlyMap<string, Template>): HomeLayout | null {
  if (house.starter !== true) return null;
  const template = templateOfHouse(house, templates);
  return template === undefined ? null : homeLayout({ template, house });
}

export interface HomeStayOptions {
  readonly minutes?: number;
  /** A home recorded hung was found to hold no door: it is to be written so. */
  readonly onDoorGone?: () => void;
}

/**
 * The shut-in of a small home, or the stay behind its door when it is recorded hung: `done` when the day came (or the shelter
 * time ended, or she was out by then), else `failed` or `stopped`. `onBegun` is told whether it began by day with minutes,
 * as the shelter step does.
 */
export async function homeShelterFlow(context: ShelterContext, home: HomeShelter, options: HomeStayOptions = {}, shouldFinish?: () => boolean, onBegun?: (byDay: boolean) => void): Promise<SkillResult> {
  if (context.signal.aborted) return stopped;
  const layout = homeLayout(home);
  const startedByDay = await context.dayCame();
  // The day can break after the step's own check: without minutes the wait below would have no end (review 2026-12-26).
  if (startedByDay && options.minutes === undefined) return withResumes(failed(HOME_NO_NIGHT + hideHealsNothing(await context.runtime.status())), []);
  if (layout === null) return failed(`my small home has no room beside its door to shut myself in: dig in with ${plainDigStep(startedByDay)} instead`);
  onBegun?.(startedByDay && options.minutes !== undefined);
  const now = context.now ?? (() => performance.now());
  const deadline = startedByDay && options.minutes !== undefined ? now() + options.minutes * timingsOf(context).minuteMs : Infinity;
  const startClock = startedByDay ? undefined : await clockOf(context.runtime);
  // Whether the last end came from the day (not from the request or the minutes): the exit's words say which.
  const exit = { byDay: false };
  // What ended the shut-in first: the request, or the day or the minutes (the end words say which). A request taken back
  // no longer counts, so each check that does not end the stay resets it.
  let endedBy: "request" | "other" | undefined;
  const originalDayCame = context.dayCame;
  const shut: ShutContext = { ...context, startedByDay, dayCame: async () => {
    if (shouldFinish?.() === true) { endedBy ??= "request"; return true; }
    if (now() >= deadline) { endedBy = "other"; return true; }
    if (startedByDay) { endedBy = undefined; return false; }
    exit.byDay = await originalDayCame();
    endedBy = exit.byDay ? "other" : undefined;
    return exit.byDay;
  } };
  const act = retryBusy(shut, (tool, input) => context.body.act(tool, input, HOME_WHY, { signal: context.signal }));
  const night: HomeNight = { causes: [], answered: false, unslept: null, slept: false, mobRefusal: null, retries: { sent: 0 }, secondTry: false };
  const result = home.house.hung === true
    ? await stayBehindDoor({ context: shut, act, layout, night, exit, onDoorGone: options.onDoorGone, shutAgain: () => shutIn(shut, act, layout, night, exit), leave: () => dayExit(shut, act, layout, exit.byDay, night.causes) })
    : await shutIn(shut, act, layout, night, exit);
  const told = withResumes(tellNight(result, night), night.causes);
  if (told.status !== "done") return told;
  const endClock = startedByDay ? undefined : await clockOf(context.runtime);
  if (!startedByDay && context.signal.aborted) return stopped;
  // A request that came first but was followed by the day's end is not the reason: the day's words stand.
  const words = endCauseWords(startClock, endClock, endedBy === "request" && !exit.byDay);
  return words === "" ? told : { ...told, detail: `${told.detail}${words}` };
}

/** The night's words after the result: she slept till morning in her bed, or the sleep did not come and why. */
function tellNight(result: SkillResult, night: HomeNight): SkillResult {
  if (result.status === "stopped") return result;
  if (night.slept) return { ...result, detail: `${result.detail}; I slept till morning in my bed${night.secondTry ? SECOND_TRY : ""}` };
  if (night.unslept === null) return result;
  return { ...result, detail: `${result.detail}; I did not sleep till morning: ${night.unslept}` };
}

/** The stay behind a hung door: walked in, then the night's wait with the stay's look and end. */
async function stayBehindDoor(stay: DoorStay): Promise<SkillResult> {
  return await walkBehindDoor(stay) ?? await waitForDay(stay.context, stay.act, stay.layout, stay.night, () => watchBehindDoor(stay), () => {
    // A slept night ends as the day's end, whichever came first (the words say the day came).
    stay.exit.byDay ||= stay.night.slept;
    return endBehindDoor(stay);
  });
}

async function shutIn(context: ShutContext, act: ShelterAct, layout: HomeLayout, night: HomeNight, exit: { byDay: boolean }): Promise<SkillResult> {
  const busy = await occupied(context, act, layout, night.causes);
  if (busy !== null) return busy;
  const shut = await closeDoorway(context, act, layout, night.causes);
  if (shut !== null) return shut;
  return waitForDay(context, act, layout, night, () => watchOnce(context, act, layout, night.causes), () => {
    // A slept night ends as the day's end, whichever came first (the words say the day came).
    exit.byDay ||= night.slept;
    return dayExit(context, act, layout, exit.byDay, night.causes);
  });
}

/** The night's wait: the bed at bedtime and one look at the home (`watch`) each slice, until day ends it (`end`). */
async function waitForDay(context: ShutContext, act: ShelterAct, layout: HomeLayout, night: HomeNight, watch: () => Promise<SkillResult | null>, end: () => Promise<SkillResult>): Promise<SkillResult> {
  for (;;) {
    if (context.signal.aborted) return stopped;
    // Asked to end before the bed: no sleep is sent after the end was asked.
    if (await context.dayCame()) return end();
    if (!night.answered && night.causes.length < MAX_RESUMES && await bedReady(context, layout) && await retryDue(context, night)) {
      // The read of who blocks the bed takes a while: a stop, the day or an asked end during it sends no sleep.
      if (context.signal.aborted) return stopped;
      if (await context.dayCame()) return end();
      await sleepAtHome(context, act, layout, night);
    }
    if (context.signal.aborted) return stopped;
    context.alive?.();
    await sleepMs(timingsOf(context).waitSliceMs, context.signal).catch(() => undefined);
    if (context.signal.aborted) return stopped;
    if (await context.dayCame()) return end();
    const trouble = await watch();
    if (trouble !== null) return trouble;
  }
}

/** Whether a `sleep` may be sent: after a refusal for mobs, only once a read of who blocks the bed says so. */
async function retryDue(context: ShelterContext, { mobRefusal }: HomeNight): Promise<boolean> {
  return mobRefusal === null || mobRefusal.retry.due(await context.runtime.bedBlockers(mobRefusal.retry.bed));
}

/**
 * One `sleep`, which the runtime answers at the wake: an answer is the night's bed, a cut call is sent again later, and a
 * refusal for mobs once they are gone.
 */
async function sleepAtHome(context: ShelterContext, act: ShelterAct, layout: HomeLayout, night: HomeNight): Promise<void> {
  night.mobRefusal?.retry.sent();
  const outcome = await act("sleep", {});
  // A busy body is given back only once the shut-in is over (`retryBusy`).
  if (context.signal.aborted || isBusy(outcome)) return;
  const told = nightOf(outcome);
  const refusal = night.mobRefusal;
  night.mobRefusal = null;
  if (!isAnswer(outcome)) {
    night.causes.push(`my sleep was cut: ${told.words}`.slice(0, 80));
    return;
  }
  if (outcome.code === MOB_REFUSAL_CODE) {
    night.mobRefusal = { words: told.words, retry: refusal?.retry ?? bedRetry(told.sleep?.bedPosition ?? layout.inner, night.retries) };
    night.unslept = told.words;
    return;
  }
  night.answered = true;
  night.slept ||= told.morning;
  night.secondTry = told.morning && refusal !== null;
  night.unslept = told.morning ? null : told.words;
}

/** The failure when someone is in the room or the doorway; null when none is. Already shut in with them, she digs out. */
async function occupied(context: ShutContext, act: ShelterAct, layout: HomeLayout, causes: string[]): Promise<SkillResult | null> {
  const occupant = homeOccupant(layout, await context.runtime.status());
  if (occupant === null) return null;
  if (await inRoom(context, layout) && (await readDoorway(context.runtime, layout)).some(isShut)) return giveUp(context, act, layout, `${occupant} is in my small home`, causes);
  return failed(`${occupant} is in my small home: I cannot shut myself in with it there; ${plainStep(context)}`);
}

/** The server puts no block where her body is: over the doorway's line, she steps to the back of the room first. */
async function clearOfDoorway(context: ShutContext, act: ShelterAct, layout: HomeLayout): Promise<SkillResult | null> {
  const { position } = await context.runtime.status();
  const [door] = layout.doorway;
  // Half a cell and half her body's width from the cell's middle.
  if (Math.abs(position.x - door.x - 0.5) >= 0.8 || Math.abs(position.z - door.z - 0.5) >= 0.8) return null;
  const back = { x: 2 * layout.inner.x - door.x, y: layout.inner.y, z: 2 * layout.inner.z - door.z };
  return walkTo(context, act, back, "could not step clear of my doorway");
}

/** Whether it is bedtime and the room can be slept in. Bedtime is the clock's night phase (it starts at tick 12542). */
async function bedReady(context: ShelterContext, layout: HomeLayout): Promise<boolean> {
  const snapshot = await context.runtime.status();
  if (snapshot.clock?.phase !== "night") return false;
  return await bedFitsRoom(context.runtime, layout, carriesFamily(snapshot.inventory, "bed")) === true;
}

/** The room as one read finds it, and whether a bed stands in it. */
async function readRoom(runtime: Pick<BotRuntime, "cellsAt" | "itemFamily">, layout: HomeLayout) {
  const beds = await runtime.itemFamily("bed");
  const cells = await runtime.cellsAt(layout.room);
  return { cells, bed: cells.some((read) => beds.includes(read.name)) };
}

/** Whether a bed stands in the room. */
export async function bedInRoom(runtime: ShelterContext["runtime"], layout: HomeLayout): Promise<boolean> {
  return (await readRoom(runtime, layout)).bed;
}

/**
 * Whether a night in the room can be slept: a bed stands in it, or one is `carried` and the room has a pair free for it
 * (`freeBedPairs`). A carried bed with no pair is put outside the home. Null when neither is read and a cell is not loaded.
 */
export async function bedFitsRoom(runtime: Pick<BotRuntime, "cellsAt" | "itemFamily">, layout: HomeLayout, carried: boolean): Promise<boolean | null> {
  const { cells, bed } = await readRoom(runtime, layout);
  if (bed) return true;
  const air = layout.room.filter((_, index) => isAir({ name: cells[index]!.name }));
  const isFree = (cell: Position) => air.some((at) => sameCell(at, cell));
  if (carried && freeBedPairs(layout.blueprint, layout.door, layout.facing, isFree).some((pair) => !cutsRoomOff(layout, pair, isFree))) return true;
  return cells.some((read) => !read.loaded) ? null : false;
}

/**
 * Whether a bed on `pair` leaves a free column of the room no way to the inner cell: the runtime refuses that pair
 * (`homeRank`, `src/world/nearby-placement.ts`) and puts the bed outside. A column is free when both its cells are.
 */
function cutsRoomOff(layout: HomeLayout, pair: readonly Position[], isFree: (cell: Position) => boolean): boolean {
  const floor = layout.room.filter((cell) => cell.y === layout.inner.y && isFree(cell) && isFree({ ...cell, y: cell.y + 1 }));
  const reach = (columns: readonly Position[]) => {
    const reached = columns.filter((cell) => sameCell(cell, layout.inner));
    for (const from of reached) reached.push(...columns.filter((cell) => Math.abs(cell.x - from.x) + Math.abs(cell.z - from.z) === 1 && !reached.includes(cell)));
    return reached;
  };
  const rest = (columns: readonly Position[]) => columns.filter((cell) => !pair.some((taken) => sameCell(taken, cell)));
  return reach(rest(floor)).length < rest(reach(floor)).length;
}

/** Gets into the room: from outside with a cell closed, the doorway is first dug open from the front cell. Null when inside. */
async function enterRoom(context: ShutContext, act: ShelterAct, layout: HomeLayout, causes: string[]): Promise<SkillResult | null> {
  if (await inRoom(context, layout)) return null;
  if ((await readDoorway(context.runtime, layout)).some(isShut)) {
    const unreached = await walkTo(context, act, layout.outer, `could not get to the outside of my doorway at ${cellOf(layout.outer)}`);
    if (unreached !== null) return unreached;
    const dug = await openDoorway(context, act, layout);
    if (dug === "cut") return resumed(context, causes, "my dig was cut", () => enterRoom(context, act, layout, causes));
    if (dug !== null) return failed(`could not open my doorway at ${cellOf(dug.cell)}: ${dug.error}; it is still closed; ${plainStep(context)}`);
  }
  return walkTo(context, act, layout.inner, "could not walk into my small home");
}

/**
 * The end a read of the home calls for, or null: a wall, floor or roof cell open (the end names it and the build that
 * fills it), or a door in the doorway (the home is hung: written, never dug).
 */
async function unfitHome(context: ShutContext, act: ShelterAct, layout: HomeLayout, home: HomeRead, causes: string[]): Promise<SkillResult | null> {
  const door = home.doorway.some(({ hold }) => hold === "door");
  if (door) context.onDoorFound?.();
  if (home.breach === null) return door ? failed(hungHomeRefusal(layout.doorway[0], context.startedByDay)) : null;
  const { why, next } = breachSteps(context, layout, home.breach);
  return door ? failed(`${why}; ${next}`) : giveUp(context, act, layout, why, causes, next);
}

/** Gets in and reads the home: the doorway's cells when it can be shut, else what ends the step. */
async function readyToShut(context: ShutContext, act: ShelterAct, layout: HomeLayout, causes: string[]): Promise<SkillResult | readonly DoorwayCell[]> {
  const outside = await enterRoom(context, act, layout, causes);
  if (outside !== null) return outside;
  const home = await readHome(context.runtime, layout);
  return await unfitHome(context, act, layout, home, causes) ?? home.doorway;
}

/**
 * Shuts the doorway from inside: gets in, checks the walls, picks up what a dig dropped when she is short, looks for an
 * occupant again, then clears and places the cells that are no full block, lower first. `null` when the doorway is shut;
 * otherwise the failure or stop that ends the step.
 */
async function closeDoorway(context: ShutContext, act: ShelterAct, layout: HomeLayout, causes: string[]): Promise<SkillResult | null> {
  let doorway = await readyToShut(context, act, layout, causes);
  if ("status" in doorway) return doorway;
  let needs = await doorwayNeeds(context, doorway);
  if (needs.blocks.length < needs.open.length) {
    const picked = await act("pick_up_items", { ...layout.doorway[0], radius: DROP_RADIUS });
    if (context.signal.aborted || taken(picked)) return stopped;
    doorway = await readyToShut(context, act, layout, causes);
    if ("status" in doorway) return doorway;
    needs = await doorwayNeeds(context, doorway);
  }
  const { open, blocks } = needs;
  if (blocks.length < open.length) return failed(`missing ${words(open.length - blocks.length)} to shut my doorway (I carry ${blocks.length}); ${plainStep(context)}`);
  // Someone may have come into the room on the way in: she is not shut in with them.
  const busy = await occupied(context, act, layout, causes) ?? await clearOfDoorway(context, act, layout);
  if (busy !== null) return busy;
  // What is neither a full block nor a door (a torch, snow) is dug before a block goes there.
  const dug = await digDoorwayCells(context, act, doorway.filter(({ hold }) => hold === "other"));
  if (dug === "cut") return resumed(context, causes, "my dig was cut", () => closeDoorway(context, act, layout, causes));
  if (dug !== null) return failed(`could not clear my doorway at ${cellOf(dug.cell)}: ${dug.error}; ${plainStep(context)}`);
  for (const [index, cell] of open.entries()) {
    const outcome = await act("raw_action", { operation: "place", block_name: blocks[index], x: cell.x, y: cell.y - 1, z: cell.z, face: "up" });
    // Nothing is taken back while a reflex holds her: the doorway is shut again from what is still air.
    if (context.signal.aborted || taken(outcome)) return resumed(context, causes, "my place was cut", () => closeDoorway(context, act, layout, causes));
    if (outcome.status !== "succeeded") return refusedPlace(context, act, layout, `the doorway place at ${cellOf(cell)} was refused: ${outcome.error ?? outcome.status}`, causes);
  }
  return null;
}

/** A refused place opens the doorway again, so she is not left half shut; a dig refused too leaves that cell closed. */
async function refusedPlace(context: ShutContext, act: ShelterAct, layout: HomeLayout, refusal: string, causes: string[]): Promise<SkillResult> {
  const dug = await openDoorway(context, act, layout);
  if (dug === "cut") return resumed(context, causes, "my dig was cut", () => refusedPlace(context, act, layout, refusal, causes));
  if (dug !== null) return failed(`${refusal}; the doorway cell ${cellOf(dug.cell)} stays closed: ${dug.error}; ${plainStep(context)}`);
  return failed(`${refusal}; my doorway is open; ${plainStep(context)}`);
}

/** The doorway is dug open and the step fails naming why, then what to do (`next`; absent: the plain dig). */
async function giveUp(context: ShutContext, act: ShelterAct, layout: HomeLayout, why: string, causes: string[], next?: string): Promise<SkillResult> {
  const dug = await openDoorway(context, act, layout);
  if (dug === "cut") return resumed(context, causes, "my dig was cut", () => giveUp(context, act, layout, why, causes, next), `${why}; ${next ?? plainStep(context)}`);
  // Each step named is a walking one: from inside, it tries the doorway again first (`openHomeDoorway`).
  if (dug !== null) {
    const then = next === undefined ? `${plainDig(context)}, which digs my doorway open first` : `${next}; either step digs my doorway open first`;
    return failed(`${why}; I could not open my doorway at ${cellOf(dug.cell)}: ${dug.error}; it is still closed; ${then}`);
  }
  return failed(`${why}; my doorway is open now; ${next ?? plainStep(context)}`);
}

/** One watch of the room, the walls and the doorway: a breach ends the shut-in, a moved or open doorway is shut again. */
async function watchOnce(context: ShutContext, act: ShelterAct, layout: HomeLayout, causes: string[]): Promise<SkillResult | null> {
  const occupant = homeOccupant(layout, await context.runtime.status());
  if (occupant !== null) return giveUp(context, act, layout, `${occupant} is in my small home`, causes);
  const home = await readHome(context.runtime, layout);
  const unfit = await unfitHome(context, act, layout, home, causes);
  if (unfit !== null) return unfit;
  const inside = await inRoom(context, layout);
  if (inside && home.doorway.every(({ hold }) => hold === "full" || hold === "unknown")) return null;
  return resumed(context, causes, inside ? "the doorway was open" : "moved out", () => closeDoorway(context, act, layout, causes));
}

/**
 * The end by day or by the shelter time: inside, the doorway is dug open (upper first) and its blocks are picked up for the
 * next night; outside, nothing is dug and the home stays as it is.
 */
async function dayExit(context: ShutContext, act: ShelterAct, layout: HomeLayout, byDay: boolean, causes: string[]): Promise<SkillResult> {
  const came = byDay ? "the day came" : "the time in my small home ended";
  if (!await inRoom(context, layout)) return { status: "done", detail: `${came} while I was out: my small home is left as it is` };
  const dug = await openDoorway(context, act, layout);
  if (dug === "cut") return resumed(context, causes, "my dig was cut", () => dayExit(context, act, layout, byDay, causes), NEXT_WALK_OPENS);
  if (dug !== null) return failed(`${came} but I could not open my doorway at ${cellOf(dug.cell)}: ${dug.error}; it is still closed; my next walking step digs it open first`);
  // The doorway is open whatever this pick-up answers.
  await act("pick_up_items", { ...layout.doorway[0], radius: DROP_RADIUS });
  return context.signal.aborted ? stopped : { status: "done", detail: `${came} and my doorway is open` };
}
