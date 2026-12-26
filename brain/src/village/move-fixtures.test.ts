// The move's scene the move tests share (move.test.ts, move-owner.test.ts): the mover beside its partner's land, the partner's
// home row, the mover's home record and places, and what its sign was told. No test here: the tests import these.
import { viewBlocksInputSchema } from "#src/actions/view-blocks/contract.ts";
import { plotBox, type PlotKind } from "../../../src/world/plots.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import { contextFor, SIGNED_TEMPLATES } from "../skills/skill-fixtures.test.ts";
import { builder } from "../skills/unfinished-note-fixtures.test.ts";
import type { VillageMoveState } from "./move.ts";

export const DIM = "minecraft:overworld";
/** The partner's home door: 60 blocks east of the mover, so its land's near edge is 50 blocks away. */
export const HOST: Position = { x: 60, y: 64, z: 0 };
export const PARTNER = "Ayla";

/** The village state of a mover: pending beside `partner` until the move is done, as the controller keeps it. */
export function moveState(options: { partner?: string; online?: boolean; door?: Position | null; dimension?: string } = {}) {
  const done: Position[] = [];
  const settings = { partner: options.partner ?? PARTNER, door: options.door ?? null, partnerOnline: options.online ?? true, dimension: options.dimension };
  const state = {
    done,
    online: settings.partnerOnline,
    pendingMove: () => (done.length > 0 ? null : { ...settings, partnerOnline: state.online }),
    moveDone: (door: Position) => void done.push(door),
  } satisfies VillageMoveState & { done: Position[]; online: boolean };
  return state;
}

/** A village row of `owner`: the plot of `kind` at `centre`; its id is past every id the fake gives (it counts from 1). */
export function villageRow(owner: string, kind: PlotKind = "home", centre: Position = HOST, regionId = 101): ProtectedArea {
  const box = plotBox(kind, centre);
  return { regionId, label: `${owner}'s ${kind}`, owner, min: box.min, max: box.max, plot: { kind, centre }, landId: regionId, dimension: DIM, village: true };
}

/** A claim of `owner` whose box runs from `min` to `max`. */
export function claim(min: Position, max: Position, owner = "Theo", door?: Position): SignClaimFact {
  return { owner, kind: "structure", pending: false, dimension: DIM, min, max, sign: min, lines: [], ...(door !== undefined && { door }) };
}

/** The mover's world: flat ground, the partner's home row, the bot at the origin with a small house's materials. */
export function scene(options: { partner?: string; online?: boolean; door?: Position | null; dimension?: string; rows?: readonly ProtectedArea[]; extra?: Partial<SkillContext> } = {}) {
  const runtime = builder();
  runtime.areas = [...(options.rows ?? [villageRow(options.partner ?? PARTNER)])];
  // The fake reads any number of cells; the runtime takes only what `view_blocks` takes.
  const read = runtime.cellsAt.bind(runtime);
  runtime.cellsAt = async (cells) => (viewBlocksInputSchema.parse({ cells: cells.map(({ x, y, z }) => ({ x, y, z })) }), read(cells));
  const move = moveState(options);
  const context = contextFor(runtime, { self: "Dirk", style: "medieval", villageMove: move, areas: [...runtime.areas], body: new Body(runtime, () => undefined, INSTANT_TYPING), ...options.extra });
  return { runtime, move, context };
}

/** A mover ready to build a signed house: its state, its home record and the places it remembers, and what the sign was told. */
export function mover(options: { sign?: boolean; online?: boolean; partner?: string; rows?: readonly ProtectedArea[] } = {}) {
  const homes: HomeRecord[] = [];
  const places: KnownPlace[] = [];
  const told: string[] = [];
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const world = scene({
    online: options.online,
    partner: options.partner,
    rows: options.rows,
    extra: {
      building, templates: SIGNED_TEMPLATES, home: () => homes.at(-1) ?? null, setHome: (home) => void homes.push(home),
      remember: (place) => void places.push(place), ownHouses: () => places,
      signLines: async (input) => { told.push(input.what); return []; },
    },
  });
  if (options.sign !== false) world.runtime.snapshot = { ...world.runtime.snapshot, inventory: [...world.runtime.snapshot.inventory, { name: "oak_sign", count: 1 }] };
  world.runtime.blockTags = { ...world.runtime.blockTags, air: ["air", "replaceable"], oak_sign: ["standing_signs"] };
  return { ...world, homes, places, told, building };
}

export const homePlotsOf = (world: ReturnType<typeof mover>, owner: string) =>
  world.runtime.areas.filter((area) => area.plot?.kind === "home" && area.owner === owner);
