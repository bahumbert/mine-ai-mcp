// The scene the claim tests share (claim-house.test.ts, claim-vote.test.ts): Ayla on Dirk's village land beside a free
// house with its sign, the context its claim_house step runs in, and the places a claim can be cut at.
import assert from "node:assert/strict";
import { houseBox } from "../building/house-site.ts";
import { planTemplate } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import { stepSchema } from "../actions.ts";
import { FREE_PLOT_LABEL } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea, SignReading } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { readClaimFacts } from "./claim-facts.ts";
import { claimOffered } from "./offer.ts";
import type { FreeHouseNote } from "./places-note.ts";
import { agreed, DIM, plotRow, villager, World } from "./village-fixtures.test.ts";

export const SELF = "Ayla";
export const at = (x: number, z: number): Position => ({ x, y: 64, z });
/** The host's home; home plots are 21 wide, so a door 21 blocks south or east stands beside it. */
export const HOST_DOOR = at(100, 0);
export const FREE_DOOR = at(100, 21);
export const SECOND_DOOR = at(121, 0);
/** A mover's old home, far from the host's land. */
export const OLD_DOOR = at(0, 0);
export const SIGN: Position = { x: FREE_DOOR.x + 1, y: 65, z: FREE_DOOR.z + 1 };
export const TEMPLATE = classicTemplate("medieval", "small")!;
export const HOUSE = houseBox(planTemplate(TEMPLATE, { door: FREE_DOOR, facing: "south" }).batches.flat());

export function freeHouse(fields: Partial<FreeHouseNote> = {}): FreeHouseNote {
  return { builder: "Dirk", door: FREE_DOOR, facing: "south", ...HOUSE, template: TEMPLATE.id, size: "small", style: "medieval", materials: {}, dimension: DIM, ...fields };
}

export const signAt = (front: readonly [string, string, string, string], fields: Partial<SignReading> = {}): SignReading =>
  ({ position: SIGN, block: "oak_sign", known: true, front: [...front], back: ["", "", "", ""], ...fields });
export const FREE_SIGN = signAt(["", "free for a newcomer", "", ""]);

/** A village row of Dirk: the host's home, or the plot of a free house it built. */
export const dirkRow = (regionId: number, door: Position, label = "home"): ProtectedArea => ({ ...plotRow(regionId, "home", door, "Dirk", { village: true }), label, landId: 51 });

interface Scene {
  /** Ayla agreed to move beside Dirk and has its old home; else it is a member with no house. */
  readonly mover?: boolean;
  /** Ayla's home, with an own row at its door. */
  readonly home?: HomeRecord;
  /** The house behind the door is a player's: no bot built it, none holds a row there and none told of it. */
  readonly player?: boolean;
  /** Further members of the village, each a bot on the board with a home beside Dirk's. */
  readonly voters?: readonly string[];
}

const VOTER_DOORS = [at(79, 0), at(100, -21)] as const;

/** Ayla on Dirk's village land with the free house Dirk built, its sign by the door, and the context its step runs in. */
export async function scene({ mover = false, home, player = false, voters = [] }: Scene = {}) {
  const world = new World([SELF, "Dirk", ...voters]);
  const ownDoor = mover ? OLD_DOOR : home?.door;
  const ayla = villager(world, SELF, { rates: { Dirk: 70 }, ...(ownDoor !== undefined && { door: ownDoor }), ...(home !== undefined && { home }) });
  const dirk = villager(world, "Dirk", { door: HOST_DOOR, rates: { Ayla: 70 } });
  if (mover) await agreed(world, ayla, dirk, "me");
  const members = new Map(voters.map((name, index) => [name, villager(world, name, { door: VOTER_DOORS[index]! })] as const));
  const memberRows = voters.map((name, index) => plotRow(70 + index, "home", VOTER_DOORS[index]!, name, { village: true }));
  const rows = [dirkRow(51, HOST_DOOR), ...(player ? [] : [dirkRow(52, FREE_DOOR, FREE_PLOT_LABEL)]), ...memberRows];
  ayla.memory.areas.push(...rows);
  ayla.runtime.areas.push(...rows);
  const memory = Object.assign(ayla.memory, {
    building: { unfinished: null as UnfinishedHouse | null },
    villageClaim: null as FreeHouseNote | null,
    villageFree: { houses: player ? [] : [freeHouse()], ended: [] } as typeof ayla.memory.villageFree,
  });
  const runtime = ayla.runtime;
  runtime.walkOnNavigate = true;
  runtime.signs = [FREE_SIGN];
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
  /** The server writes the lines on the sign. */
  const write = (input: Readonly<Record<string, unknown>>) => {
    const lines = input.lines as string[];
    runtime.signs = runtime.signs.map((sign) => sign.position.x === input.x && sign.position.z === input.z
      ? { ...sign, front: [lines[0] ?? "", lines[1] ?? "", lines[2] ?? "", lines[3] ?? ""] } : sign);
  };
  runtime.succeedEffects.place_sign = write;
  const logs: string[] = [];
  const run = (door: Position = FREE_DOOR, extra: Partial<SkillContext> = {}, say?: string): Promise<SkillResult> =>
    runStep(stepSchema.parse({ skill: "claim_house", ...door, ...(say !== undefined && { say }) }), contextFor(runtime, {
      self: SELF, areas: memory.areas, claims: memory.claims, building: memory.building, villageMove: ayla.controller,
      home: () => memory.home, setHome: (next) => { memory.home = next; }, remember: (place) => { memory.places.push(place); },
      signLines: async () => ["my house"], houseClaim: { memory, log: (line) => logs.push(line) }, ...extra,
    }));
  const offered = async () => claimOffered(await readClaimFacts({ memory, self: SELF, dimension: DIM, pendingMover: ayla.controller.pendingMove() !== null, query: (sql) => runtime.queryBotData(sql), world: runtime, log: () => undefined, votes: ayla.controller.claimVotes.facts() }));
  ayla.controller.saw(ayla.snapshot());
  return { world, ayla, dirk, members, memory, runtime, run, write, offered, logs };
}

export type ClaimScene = Awaited<ReturnType<typeof scene>>;

export const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
/** The calls that change the world or the store, in order. */
export const changes = (s: ClaimScene) => s.runtime.submitted.map((call) => call.tool).filter((tool) => tool === "place_sign" || tool === "protect_region" || tool === "unprotect_region");
export const claimNotes = (s: ClaimScene) => s.ayla.notes.flatMap((note) => note.kind === "claim" ? [note.claim?.door ?? null] : []);

export function assertHome(s: ClaimScene, door: Position = FREE_DOOR): HomeRecord {
  const home = s.memory.home;
  assert.ok(home !== null, "it has a home");
  assert.deepEqual([home.door, home.moved, home.house.owner, home.house.claim?.placed], [door, true, SELF, true]);
  return home;
}

/** Each place a claim can be cut at, armed to stop the step there. */
export const CUTS: Readonly<Record<string, (s: ClaimScene, stop: AbortController) => void>> = {
  walk: (s, stop) => { s.runtime.succeedEffects.navigate = () => stop.abort(); },
  sign: (s, stop) => { s.runtime.succeedEffects.place_sign = (input) => { s.write(input); stop.abort(); }; },
  release: (s, stop) => {
    const release = s.runtime.unprotectRegion.bind(s.runtime);
    s.runtime.unprotectRegion = async (regionId) => { const answer = await release(regionId); stop.abort(); return answer; };
  },
  plot: (s, stop) => {
    const protect = s.runtime.protectPlot.bind(s.runtime);
    s.runtime.protectPlot = async (request) => { const answer = await protect(request); stop.abort(); return answer; };
  },
};
