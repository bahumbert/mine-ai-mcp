// The model of the village's warehouse events (review of 2026-12-28, the look at the warehouse alone): orders drawn from a
// seed over 3 or 4 bots on the real controllers, board, rows, note and recall, the checks of what each bot then knows, and
// the shortest order that still fails. The build itself, the walk and the model's choices are stood in for.
import { plotBox } from "../../../src/world/plots.ts";
import { TEMPLATES } from "../building/templates.ts";
import { memoryNote, recall, type Memory } from "../memory.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import { BUILDER_TASTES, detail } from "./build-as-fixtures.test.ts";
import type { WarehouseTold } from "./card.ts";
import type { WarehouseNote } from "./places-note.ts";
import { DIM, plotRow, villager, World, type Villager } from "./village-fixtures.test.ts";
import { startWarehouse, turnedUpWarehouseRefusal } from "./warehouse-build.ts";
import { usableWarehouse } from "./warehouse.ts";

const STEPS = 30;
const NAMES = ["Ayla", "Theo", "Mo", "Dirk"];
const home = (name: string) => ({ x: 21 * NAMES.indexOf(name), y: 64, z: 0 });

/** What a setting draws beside the warehouse's own events: bots removed and added back, and brain restarts. */
export interface Setting {
  readonly name: string;
  readonly leaving: boolean;
  readonly restarts: boolean;
  /**
   * The events of the second look as well: the wall clock set back, a day passing in the middle, a fourth bot that joins
   * the village late, and the second ask before a warehouse's plot is reserved. Apart, so the other settings' seeds keep
   * what they draw.
   */
  readonly widened?: true;
}

export const SETTINGS = {
  stay: { name: "nobody leaves", leaving: false, restarts: false },
  leave: { name: "bots removed and added back", leaving: true, restarts: false },
  restart: { name: "bots removed and added back, with brain restarts", leaving: true, restarts: true },
  widened: { name: "with a clock set back, a day in the middle and a late member", leaving: true, restarts: true, widened: true },
} as const satisfies Record<string, Setting>;

const DAY_MS = 1_440 * 60_000;

/** One event: what happens, to whom, and a number that picks among its ways (a door, a teller, a chat on the way). */
export type Op = readonly [kind: string, name: string, pick: number];

const kindsOf = ({ leaving, restarts, widened }: Setting) => ["start", "start", "reserve", "reserve", "reserve", "finish", "finish", "stop", "resume", "status", "status", "status", "status", "chat", "chat", "store", "release", "release", "abandon", "refuse",
  ...(leaving ? ["remove", "back", "back", "begin", "begin"] : []), ...(restarts ? ["restart"] : []), ...(widened ? ["clock", "day", "join", "join"] : [])];

/** The events of one seed (mulberry32); one that cannot be now is skipped by the run. */
function* drawn(seed: number, names: readonly string[], setting: Setting): Generator<Op> {
  const kinds = kindsOf(setting);
  let state = seed >>> 0;
  const next = (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
  };
  for (let draws = 0; draws < STEPS * 40; draws++) yield [kinds[next(kinds.length)]!, names[next(names.length)]!, next(1000)];
}

/**
 * The one kind of wrong no word can repair, so no bot can be asked to: nobody had heard that a warehouse was finished when
 * a restart took every card, its builder out of the game. Only the builder's return tells it.
 */
export const UNHEARD = "one finished and never heard of before a restart its builder missed: a member cannot use it";

/** A warehouse that stands or is being built, whoever knows of it. */
interface Standing {
  readonly builder: string;
  readonly door: { readonly x: number; readonly y: number; readonly z: number };
  ready: boolean;
  /** A restart found it finished with its builder out of the game and no member knowing so ({@link UNHEARD}). */
  unheard?: true;
}

interface Seat {
  bot: Villager;
  /** In the game. */
  on: boolean;
  /** Its run began: it has had its first status. */
  begun: boolean;
  /** A brain restart left it to join again. */
  queued: boolean;
  phase: "walking" | "building" | null;
  /** How many releases of a village row its store still refuses. */
  refuse: number;
}

interface Run {
  readonly names: readonly string[];
  readonly setting: Setting;
  /** The bot not yet a member of the village: it gets the cards all the same, and holds no row. Null once it joined. */
  outsider: string | null;
  world: World;
  truth: Standing[];
  readonly seats: Map<string, Seat>;
}

const key = (of: { readonly builder: string; readonly door: { readonly x: number; readonly z: number } } | null | undefined) => (of ? `${of.builder}@${of.door.x},${of.door.z}` : "none");
const rowKey = (row: ProtectedArea) => key({ builder: row.owner, door: row.plot!.centre });
const seatOf = (run: Run, name: string) => run.seats.get(name)!;
const builtBy = (run: Run, name: string) => run.truth.find((warehouse) => warehouse.builder === name);
const noteOf = (bot: Villager): WarehouseNote | null => bot.memory.villagePlaces;

function newWorld(names: readonly string[], removed: Iterable<string> = []): World {
  const world = new World(names);
  for (const name of removed) world.removed.add(name);
  return world;
}

const refresh = (bot: Villager) => bot.memory.areas.splice(0, bot.memory.areas.length, ...bot.runtime.areas);

/** A villager for `name` in the run's world, its store refusing as many releases of a village row as its seat says. */
function seated(run: Run, name: string, begun: boolean): Villager {
  const bot = villager(run.world, name, { door: home(name), tastes: BUILDER_TASTES });
  const seat: Seat = { bot, on: true, begun, queued: false, phase: null, refuse: 0 };
  run.seats.set(name, seat);
  const release = bot.runtime.unprotectRegion.bind(bot.runtime);
  bot.runtime.unprotectRegion = async (id: number) => {
    if (seat.refuse === 0 || !bot.runtime.areas.find((area) => area.regionId === id)?.village) return release(id);
    seat.refuse -= 1;
    return { status: "failed", error: "[STORE_BUSY]" };
  };
  return bot;
}

async function status(run: Run, name: string): Promise<void> {
  const { bot } = seatOf(run, name);
  refresh(bot);
  await bot.controller.atStatus(bot.snapshot());
}

/** Its part of a new process: its store and its notes stay. */
function rejoin(run: Run, name: string): void {
  run.world.removed.delete(name);
  for (const warehouse of run.truth) if (warehouse.builder === name) delete warehouse.unheard; // its own card tells it again
  const old = seatOf(run, name).bot;
  const bot = seated(run, name, false);
  const { unfinished } = old.memory.building;
  bot.runtime.areas = [...old.runtime.areas];
  bot.runtime["nextRegionId"] = old.runtime["nextRegionId"]; // a store never gives one row id twice
  bot.notes.push(...old.notes);
  refresh(bot);
  const contexts = [{ kind: "unfinished_house", house: unfinished } as Memory, ...[...old.notes].reverse()].map((note) => memoryNote(note).context);
  const kept = recall(contexts, { places: 8, lately: 10, farms: 10, times: 10 });
  Object.assign(bot.memory, { places: old.memory.places, villagePlaces: kept.villagePlaces, villageWarehouseEnded: kept.villageWarehouseEnded, villageFree: kept.villageFree });
  bot.memory.building.unfinished = unfinished;
  bot.controller.load(kept.village, kept);
}

/** What a build of `name`'s reads of its village. */
function contextOf(run: Run, name: string): SkillContext {
  const { bot } = seatOf(run, name);
  return { villageMove: bot.controller, areas: bot.memory.areas, self: name, building: bot.memory.building } as unknown as SkillContext;
}

/** Why `name` may not start or resume the warehouse, or null with its job taken. */
function refusal(run: Run, name: string, unfinished: UnfinishedHouse | null): string | null {
  const refused = startWarehouse(contextOf(run, name), TEMPLATES.get("tithe-barn")!, { unfinished, resumed: unfinished, dimension: DIM });
  return refused === null ? null : detail(refused);
}

const toldAt = (builder: string, door: Standing["door"]): WarehouseTold => ({ builder, door, facing: "south", ...plotBox("warehouse", door), template: "medieval-small", ready: false, stock: [] });

function endStep(run: Run, name: string): void {
  const seat = seatOf(run, name);
  seat.phase = null;
  if (seat.bot.memory.building.unfinished === null) seat.bot.controller.warehouse.endJob();
}

/** Releases the plot of its own warehouse, finished or not, as `release_area` and `abandon_house` do. */
async function giveBack(run: Run, name: string, pick: number): Promise<void> {
  const { bot } = seatOf(run, name);
  const warehouse = builtBy(run, name)!;
  run.truth.splice(run.truth.indexOf(warehouse), 1);
  await bot.runtime.unprotectRegion(bot.runtime.areas.find((area) => area.plot?.kind === "warehouse" && area.owner === name)!.regionId);
  refresh(bot);
  if (pick % 3 === 0) await status(run, name); // a chat heard in the middle
  bot.memory.building.unfinished = null;
  bot.controller.warehouse.released(warehouse.door);
}

async function reserve(run: Run, name: string, pick: number): Promise<boolean> {
  const seat = seatOf(run, name);
  const { bot } = seat;
  if (seat.phase !== "walking") return false;
  // The build's second ask, another's warehouse having come to be known on the walk.
  if (run.setting.widened && turnedUpWarehouseRefusal(contextOf(run, name)) !== null) {
    endStep(run, name);
    return true;
  }
  const free = run.names.flatMap((of) => [17, -17].map((z) => ({ ...home(of), z }))).filter((door) => !run.truth.some((other) => other.door.x === door.x && other.door.z === door.z));
  const door = free[pick % free.length]!;
  if ((await bot.runtime.protectPlot({ kind: "warehouse", centre: door, label: "house", reason: "", owner: name })).status === "failed") {
    endStep(run, name);
    return true;
  }
  refresh(bot);
  run.truth.push({ builder: name, door, ready: false });
  seat.phase = "building";
  bot.memory.building.unfinished = { kind: "small medieval house", template: "medieval-small", as: "warehouse", site: { door, facing: "south" }, part: 1, owner: name, dimension: DIM };
  bot.controller.warehouse.reserved(toldAt(name, door), DIM);
  return true;
}

async function finish(run: Run, name: string, pick: number): Promise<boolean> {
  const seat = seatOf(run, name);
  const { bot } = seat;
  const warehouse = builtBy(run, name);
  if (seat.phase !== "building" || !warehouse) return false;
  warehouse.ready = true;
  bot.memory.building.unfinished = null;
  const { door } = warehouse;
  const house = { template: "medieval-small", size: "small" as const, style: "medieval", door, facing: "south" as const, dimension: DIM, materials: {}, as: "warehouse" as const };
  bot.memory.places = [...bot.memory.places.filter((place) => place.house?.door.x !== door.x || place.house.door.z !== door.z), { name: "the shared warehouse", detail: "", house }];
  if (pick % 4 === 0) await status(run, name); // a chat heard in the middle
  bot.controller.warehouse.built(door);
  endStep(run, name);
  return true;
}

type Act = (run: Run, name: string, pick: number) => Promise<boolean | void>;

/** What each event does to a bot in the game whose run began; false when it cannot be now. */
const ACTS: Readonly<Record<string, Act>> = {
  status: async (run, name) => (seatOf(run, name).phase ? false : status(run, name)),
  chat: async (run, name, pick) => {
    const from = run.names[pick % run.names.length]!;
    const teller = seatOf(run, from);
    if (from !== name && teller.on && teller.begun) teller.bot.controller.told([name]);
    await status(run, name);
  },
  start: async (run, name) => {
    const seat = seatOf(run, name);
    if (seat.phase || seat.bot.memory.building.unfinished || refusal(run, name, null) !== null) return false;
    seat.phase = "walking";
  },
  reserve,
  finish,
  stop: async (run, name) => (seatOf(run, name).phase ? endStep(run, name) : false),
  resume: async (run, name) => {
    const seat = seatOf(run, name);
    const { unfinished } = seat.bot.memory.building;
    if (seat.phase || !unfinished || refusal(run, name, unfinished) !== null) return false;
    seat.bot.controller.warehouse.reserved(toldAt(name, unfinished.site.door), DIM);
    seat.phase = "building";
  },
  store: async (run, name, pick) => {
    const { bot, phase } = seatOf(run, name);
    const used = usableWarehouse(bot.controller.warehouse, bot.memory.areas, DIM);
    if (phase || used === null) return false;
    if (pick % 2) await status(run, name); // a chat heard on the way
    const stock = [{ item: `seen_${key(used)}`, count: 1 }];
    bot.controller.warehouse.stocked(stock, stock, used);
  },
  release: async (run, name, pick) => (seatOf(run, name).phase || !builtBy(run, name)?.ready ? false : giveBack(run, name, pick)),
  abandon: async (run, name, pick) => (seatOf(run, name).phase || builtBy(run, name)?.ready !== false ? false : giveBack(run, name, pick)),
  remove: async (run, name) => {
    Object.assign(seatOf(run, name), { on: false, phase: null });
    run.world.remove(name);
  },
  refuse: async (run, name, pick) => { seatOf(run, name).refuse = 1 + (pick % 2); },
};

/**
 * Whether a bot other than its builder can come to know `warehouse` is finished: it notes it so, or holds its village row
 * (which it takes as standing once it notes nothing and the builder is in no list), and does not note it as unfinished.
 */
function isHeard(run: Run, warehouse: Standing): boolean {
  return run.names.filter((name) => name !== warehouse.builder && name !== run.outsider).some((name) => {
    const { bot } = seatOf(run, name);
    const note = noteOf(bot);
    if (note !== null && key(note) === key(warehouse)) return note.ready === true;
    return bot.runtime.areas.some((area) => area.plot?.kind === "warehouse" && rowKey(area) === key(warehouse));
  });
}

/** A new process: the board and every card are lost, and each bot in the game is to join again. */
function restart(run: Run): void {
  for (const warehouse of run.truth) if (warehouse.ready && run.world.removed.has(warehouse.builder) && !isHeard(run, warehouse)) warehouse.unheard = true;
  const world = newWorld(run.names, run.world.removed);
  world.time = run.world.time;
  world.wall = run.world.wall;
  run.world = world;
  for (const seat of run.seats.values()) if (seat.on) Object.assign(seat, { on: false, queued: true });
}

/** A home row of `of`'s on the village land, as `bot`'s land holds it. */
function memberRow(run: Run, bot: string, of: string): void {
  seatOf(run, bot).bot.runtime.areas.push(plotRow(9000 + run.names.indexOf(of), "home", home(of), of, { village: true }));
}

/** The outsider becomes a member: its land holds the others' homes and theirs hold its own. False with none. */
function join(run: Run): boolean {
  const joiner = run.outsider;
  if (joiner === null) return false;
  run.outsider = null;
  for (const name of run.names.filter((other) => other !== joiner)) {
    memberRow(run, name, joiner);
    memberRow(run, joiner, name);
  }
  return true;
}

/** An event of the whole village, not of one bot; false when it cannot be now. */
const VILLAGE_ACTS: Readonly<Record<string, (run: Run, pick: number) => boolean | void>> = {
  restart,
  /** The wall clock goes back some hours; the monotonic one does not. */
  clock: (run, pick) => { run.world.wall -= (1 + (pick % 6)) * 3_600_000; },
  day: (run) => {
    run.world.wall += DAY_MS;
    run.world.time += DAY_MS;
  },
  join,
};

/** One event; false when it cannot be now. A step is decided on a status just read, as the agent reads one before it. */
async function step(run: Run, [kind, name, pick]: Op): Promise<boolean | void> {
  run.world.wall += 30_000 + pick;
  run.world.time += 30_000 + pick;
  const village = VILLAGE_ACTS[kind];
  if (village) return village(run, pick);
  const seat = seatOf(run, name);
  if (seat.queued || (kind === "back" && !seat.on)) return rejoin(run, name);
  if (!seat.on || kind === "back" || (seat.begun && kind === "begin")) return false;
  if (!seat.begun) {
    seat.begun = true;
    return seat.bot.controller.startRun(seat.bot.snapshot());
  }
  if (seat.phase || !["start", "resume", "store", "release", "abandon"].includes(kind)) return ACTS[kind]!(run, name, pick);
  await status(run, name);
  return ACTS[kind]!(run, name, pick);
}

/** Each bot's note and warehouse rows, and what stands: the trace of a replayed order. */
function show(run: Run, when: string): string {
  const bots = run.names.map((name) => {
    const { bot, on } = seatOf(run, name);
    const note = noteOf(bot);
    const rows = bot.memory.areas.filter((area) => area.plot?.kind === "warehouse").map(rowKey).join(" ") || "none";
    return `      ${name}${on ? "" : " (off)"}: ${key(note)}${note ? ` ${note.ready ? "ready" : "unfinished"} ${note.source}` : ""}, rows ${rows}, ends ${bot.memory.villageWarehouseEnded.map((end) => `${key({ builder: end.builder, door: end.ended })}`).join(" ") || "none"}`;
  });
  return `  ${when}\n${bots.join("\n")}\n      stands: ${run.truth.map((warehouse) => key(warehouse) + (warehouse.ready ? " ready" : " unfinished")).join(" ") || "none"}`;
}

async function rounds(run: Run, count: number): Promise<void> {
  for (let round = 0; round < count; round++) {
    for (const name of run.names) {
      if (!seatOf(run, name).on) continue;
      run.world.wall += 60_000;
      run.world.time += 60_000;
      await status(run, name);
    }
  }
}

/** What is wrong with what one bot in the game knows. */
function wrongsOf(run: Run, name: string, dayPassed: boolean): string[] {
  const { bot, phase } = seatOf(run, name);
  const isOn = (of: string) => seatOf(run, of).on;
  const found: string[] = [];
  const note = noteOf(bot);
  const real = note ? run.truth.find((warehouse) => key(warehouse) === key(note)) : undefined;
  if (note && !real) found.push("notes one that ended");
  if (real && !real.ready && !isOn(real.builder) && dayPassed) found.push("notes an unfinished one of a gone builder");
  if (real && !real.ready && note?.ready) found.push("notes an unfinished one as ready");
  if (bot.runtime.areas.some((area) => area.plot?.kind === "warehouse" && !run.truth.some((warehouse) => key(warehouse) === rowKey(area)))) found.push("a row of one that ended");
  const used = usableWarehouse(bot.controller.warehouse, bot.memory.areas, DIM);
  const standing = run.truth.filter((warehouse) => warehouse.ready);
  if (standing.length > 0 && !standing.some((warehouse) => used && key(warehouse) === key(used))) {
    const removed = standing.every((warehouse) => warehouse.unheard) ? UNHEARD : "one of a removed builder stands, a member cannot use it";
    found.push(standing.some((warehouse) => isOn(warehouse.builder)) ? "one stands, a member cannot use it" : removed);
  }
  if (note?.stock?.some((seen) => seen.item !== `seen_${key(note)}`)) found.push("stock of another warehouse");
  const why = !phase && bot.memory.building.unfinished ? refusal(run, name, bot.memory.building.unfinished) : null;
  if (why && !run.truth.some((other) => other.builder !== name && why.includes(`x=${other.door.x} y=64 z=${other.door.z}`))) found.push("told to give up its own for one that is not there");
  return found;
}

/** What is wrong with the village as it now stands; nothing to say with fewer than two members in the game. */
function check(run: Run, dayPassed: boolean): string[] {
  const on = run.names.filter((name) => seatOf(run, name).on && name !== run.outsider);
  if (on.length < 2) return [];
  const notes = on.map((name) => noteOf(seatOf(run, name).bot));
  const waits = !dayPassed && notes.some((note) => note && !note.ready && !on.includes(note.builder)); // a removed builder is awaited for a day
  const found = new Set(on.flatMap((name) => wrongsOf(run, name, dayPassed)));
  if (!waits && new Set(notes.map(key)).size > 1) found.add("members differ");
  const someoneBuilds = run.truth.some((warehouse) => seatOf(run, warehouse.builder).on) || on.some((name) => seatOf(run, name).bot.controller.warehouse.offered() || seatOf(run, name).phase);
  if (!run.truth.some((warehouse) => warehouse.ready) && !waits && !someoneBuilds) found.add("none stands, none is offered");
  return [...found];
}

/** The village of `names`, each a member of every other's land; in a widened setting a fourth bot is not one yet. */
function opened(names: readonly string[], setting: Setting): Run {
  const outsider = setting.widened && names.length === NAMES.length ? names.at(-1)! : null;
  const run: Run = { names, setting, outsider, world: newWorld(names), truth: [], seats: new Map() };
  for (const name of names) seated(run, name, true);
  const members = names.filter((name) => name !== outsider);
  for (const name of members) for (const other of members) if (other !== name) memberRow(run, name, other);
  return run;
}

/** How a run is played: its setting, where the events that happened go, and what each state is told to. */
export interface PlayOptions {
  readonly setting?: Setting;
  readonly done?: Op[];
  readonly trace?: (state: string) => void;
}

/**
 * Plays `ops` until {@link STEPS} of them happened, lets the bots in the game read each other's cards and returns what is
 * then wrong; with a bot removed, two days later once more ({@link UNHEARD} alone does not stop it there).
 */
export async function play(names: readonly string[], ops: Iterable<Op>, { setting = SETTINGS.stay, done = [], trace }: PlayOptions = {}): Promise<string[]> {
  const run = opened(names, setting);
  for (const op of ops) {
    if ((await step(run, op)) === false) continue;
    trace?.(show(run, op.join(" ")));
    if (done.push(op) >= STEPS) break;
  }
  for (const name of names) {
    seatOf(run, name).refuse = 0;
    if (seatOf(run, name).queued) rejoin(run, name);
  }
  for (const name of names) {
    const seat = seatOf(run, name);
    if (!seat.on || seat.begun) continue;
    seat.begun = true;
    await seat.bot.controller.startRun(seat.bot.snapshot());
  }
  await rounds(run, 3);
  trace?.(show(run, "settled"));
  const first = check(run, false);
  if (first.some((wrong) => wrong !== UNHEARD) || names.every((name) => seatOf(run, name).on)) return first;
  for (const ms of [0, 2 * DAY_MS, 0]) {
    run.world.time += ms;
    run.world.wall += ms;
    await rounds(run, 1);
  }
  await rounds(run, 3);
  trace?.(show(run, "two days later"));
  return [...new Set([...first, ...check(run, true).map((wrong) => (wrong === UNHEARD ? wrong : `later: ${wrong}`))])];
}

/** The shortest order found that still shows `wrong`: runs of 4 events or fewer are left out while it stays. */
async function shortest(setting: Setting, names: readonly string[], ops: readonly Op[], wrong: string): Promise<readonly Op[]> {
  let best = ops;
  for (const size of [4, 3, 2, 1, 2, 1]) {
    for (let at = 0; at + size <= best.length;) {
      const less = [...best.slice(0, at), ...best.slice(at + size)];
      if ((await play(names, less, { setting })).includes(wrong)) best = less;
      else at += 1;
    }
  }
  return best;
}

/** One kind of wrong found: how many runs showed it, and the first seed that did with its shortest order. */
export interface Found {
  readonly wrong: string;
  readonly count: number;
  readonly seed: number;
  readonly order: string;
}

/** Plays each seed of a setting (3 bots on an even seed, 4 on an odd one): the runs that failed and what they showed. */
export async function playSeeds(setting: Setting, seeds: readonly number[]): Promise<{ readonly failed: readonly number[]; readonly found: readonly Found[] }> {
  const failed: number[] = [];
  const seen = new Map<string, { count: number; seed: number; names: readonly string[]; ops: readonly Op[] }>();
  for (const seed of seeds) {
    const names = NAMES.slice(0, 3 + (seed % 2));
    const done: Op[] = [];
    const wrongs = await play(names, drawn(seed, names, setting), { setting, done });
    if (wrongs.length > 0) failed.push(seed);
    for (const wrong of wrongs) {
      const known = seen.get(wrong);
      if (known) known.count += 1;
      else seen.set(wrong, { count: 1, seed, names, ops: done });
    }
  }
  const found: Found[] = [];
  for (const [wrong, { count, seed, names, ops }] of seen) found.push({ wrong, count, seed, order: `${names.length} bots ${JSON.stringify(await shortest(setting, names, ops, wrong))}` });
  return { failed, found };
}
