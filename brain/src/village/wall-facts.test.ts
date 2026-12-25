// The wall hint (collaboration S5, Task 15, spec D7 and D10) and the work prompt's wall line (Task 16): a member's open wall tells what it can build.
import assert from "node:assert/strict";
import test from "node:test";
import { preferencesSchema } from "../persona.ts";
import { plotRow } from "./wall-fixtures.test.ts";
import { VillageBoard } from "./board.ts";
import type { LandCard } from "./card.ts";
import { wallExtra, wallHint, wallListHost, wallStretchList, type WallHintFacts, type WallListHost } from "./wall-facts.ts";
import type { WallFacts, WallGate, WallRun } from "./wall-read.ts";

const run = (id: string, state: WallRun["state"], over: Partial<WallRun> = {}): WallRun => ({ id, from: { x: 0, z: 0 }, to: { x: 0, z: 0 }, state, fill: state === "to_build" ? 1 : 0, partlyStanding: false, ...over });

/** A stretch of `length` blocks along the z axis from its start, needing `fill` blocks. */
const stretch = (id: string, start: { x: number; z: number }, length: number, fill: number, over: Partial<WallRun> = {}): WallRun =>
  run(id, "to_build", { from: start, to: { x: start.x, z: start.z + length - 1 }, fill, ...over });

const gate = (id: string, standing: boolean): WallGate => ({ id, side: "north", x: 44, z: 12, standing, y: 64, leadsOut: true });

/** A gate's run: one block at x, z. */
const gateRun = (id: string, x: number, z: number): WallRun => run(id, "to_build", { from: { x, z }, to: { x, z } });

/** A wall read with the given gates and runs; complete, and open unless `closed` says otherwise. */
const wall = (over: Partial<WallFacts> = {}): WallFacts => ({ gates: [], standing: [], runs: [], complete: true, closed: false, old: [], takeDownDue: false, ...over });

const open: WallHintFacts = { member: true, skill: true, wall: wall({ runs: [run("north 40,12", "to_build"), run("north 42,12", "standing")] }) };

const text = (facts: WallHintFacts): string[] => wallHint(facts).map((line) => line.text);

test("a closed wall, a wall not read yet, or a bot that is no member gives no hint", () => {
  // A to_build run, so only the closed flag can empty the hint.
  assert.deepEqual(wallHint({ member: true, skill: true, wall: wall({ closed: true, runs: [run("north 40,12", "to_build")] }) }), []);
  assert.deepEqual(wallHint({ member: true, skill: true, wall: undefined }), []);
  assert.deepEqual(wallHint({ member: false, skill: true, wall: open.wall }), []);
});

test("a persona without the wall skill gets neither the hint nor the list, though its wall is open and it is a member", () => {
  const withoutSkill: WallHintFacts = { member: true, skill: false, wall: open.wall };
  assert.deepEqual(wallHint(withoutSkill), []);
  assert.equal(wallStretchList(withoutSkill, host()), undefined);
  assert.deepEqual(wallExtra({ memory: withoutSkill, board: undefined, self: "Ayla", areas: [], at: { x: 0, z: 0 }, dimension: "overworld" }), {});
  // The control: the same facts with the skill do give the list line.
  assert.notEqual(wallStretchList({ ...withoutSkill, skill: true }, host()), undefined);
});

test("a wall with only gaps or unread stretches has nothing to build: no hint", () => {
  assert.deepEqual(wallHint({ member: true, skill: true, wall: wall({ runs: [run("north 40,12", "gap"), run("east 8,3", "unread")] }) }), []);
});

test("an open wall's stretch to build is one pressing building line, naming it with the blocks it needs", () => {
  const facts: WallHintFacts = { member: true, skill: true, wall: wall({ runs: [stretch("north 40,12", { x: 40, z: 12 }, 7, 14)] }) };
  assert.deepEqual(wallHint(facts), [{ activities: ["building"], pressing: true, text: "your village's wall is open: 1 stretch to build (north 40,12, needs 14)" }]);
});

test("two stretches to build name the first, then '; ..'", () => {
  const two: WallHintFacts = { member: true, skill: true, wall: wall({ runs: [stretch("east 8,3", { x: 8, z: 3 }, 5, 5), stretch("east 8,5", { x: 8, z: 5 }, 4, 4)] }) };
  assert.deepEqual(text(two), ["your village's wall is open: 2 stretches to build (east 8,3, needs 5; ..)"]);
});

test("gates come first, then the stretches to build, then the partly standing ones; a standing gate is no work", () => {
  const facts: WallHintFacts = {
    member: true,
    skill: true,
    wall: wall({ gates: [gate("gate north 44,12", false)], runs: [run("gate north 44,12", "to_build"), stretch("east 8,3", { x: 8, z: 3 }, 5, 5), stretch("east 8,5", { x: 8, z: 5 }, 4, 2, { partlyStanding: true }), run("east 9,9", "standing")] }),
  };
  assert.deepEqual(text(facts), ["your village's wall is open: 1 gate to build (gate north 44,12, needs 1), 1 stretch to build (east 8,3, needs 5), 1 partly standing (east 8,5, needs 2)"]);
  const standing: WallHintFacts = { member: true, skill: true, wall: wall({ gates: [gate("gate north 44,12", true)], runs: [run("gate north 44,12", "standing"), stretch("east 8,3", { x: 8, z: 3 }, 5, 5)] }) };
  assert.deepEqual(text(standing), ["your village's wall is open: 1 stretch to build (east 8,3, needs 5)"]);
});

// The work prompt's wall line: the stretches and gates a member may build, gates first then the nearest, at most four.
const host = (over: Partial<WallListHost> = {}): WallListHost => ({ at: { x: 0, z: 0 }, holderOf: () => undefined, feelingOf: () => "neutral", members: [], ...over });

test("no list without a member, a wall read, or anything to build", () => {
  assert.equal(wallStretchList(undefined, host()), undefined);
  assert.equal(wallStretchList({ member: false, skill: true, wall: wall({ runs: [stretch("west 1,0", { x: 1, z: 0 }, 6, 6)] }) }, host()), undefined, "no member: no line");
  assert.equal(wallStretchList({ member: true, skill: true, wall: wall({ runs: [run("west 1,0", "standing")] }) }, host({ members: ["Ayla"], feelingOf: () => "loves" })), undefined, "nothing to build: the tastes alone are no line");
  assert.equal(wallStretchList({ member: true, skill: true, wall: wall() }, host()), undefined);
  assert.equal(wallStretchList({ member: true, skill: true, wall: wall({ closed: true, runs: [run("west 1,0", "to_build")] }) }, host()), undefined, "closed");
});

test("gates come first, nearest first, then the nearest stretch, whatever the order of the read", () => {
  const facts: WallHintFacts = {
    member: true,
    skill: true,
    wall: wall({
      gates: [gate("gate north 44,12", false), gate("gate north 20,12", false)],
      runs: [gateRun("gate north 44,12", 44, 12), gateRun("gate north 20,12", 20, 12), stretch("west 30,0", { x: 30, z: 0 }, 6, 6), stretch("west 1,0", { x: 1, z: 0 }, 6, 6)],
    }),
  };
  assert.equal(wallStretchList(facts, host()), "gate north 20,12 1 long needs 1; gate north 44,12 1 long needs 1; west 1,0 6 long needs 6; west 30,0 6 long needs 6");
});

test("the stretches to build and the partly standing ones are one list by distance, each measured to its nearer end", () => {
  const facts: WallHintFacts = {
    member: true,
    skill: true,
    wall: wall({
      runs: [
        stretch("west 30,0", { x: 30, z: 0 }, 6, 6),
        stretch("west 3,0", { x: 3, z: 0 }, 6, 6),
        stretch("west 5,0", { x: 5, z: 0 }, 6, 2, { partlyStanding: true }),
        // Its far end is `from` (7 away), its near end `to` (1 away); the next one's near end is `from` (2 away, `to` 8).
        stretch("west 0,-7", { x: 0, z: -7 }, 7, 7),
        stretch("west 0,2", { x: 0, z: 2 }, 7, 7),
      ],
    }),
  };
  assert.equal(wallStretchList(facts, host()), "west 0,-7 7 long needs 7; west 0,2 7 long needs 7; west 3,0 6 long needs 6; west 5,0 6 long needs 2; ..");
});

test("every member whose card loves or dislikes building is named once after the list, holder or not; a neutral one is not", () => {
  const facts: WallHintFacts = { member: true, skill: true, wall: wall({ runs: [stretch("west 1,0", { x: 1, z: 0 }, 6, 6), stretch("west 30,0", { x: 30, z: 0 }, 6, 6)] }) };
  const feelings: Record<string, "loves" | "likes" | "neutral" | "dislikes" | "hates"> = { Ayla: "loves", Tom: "neutral", Dirk: "hates", Noor: "dislikes", Sam: "likes" };
  const list = wallStretchList(facts, host({ members: Object.keys(feelings), holderOf: () => "Ayla", feelingOf: (name) => feelings[name]! }));
  assert.equal(list, "west 1,0 6 long needs 6, Ayla is building it; west 30,0 6 long needs 6, Ayla is building it; Ayla loves building; Dirk dislikes building; Noor dislikes building");
});

test("at most four are listed; a fifth is '; ..', before the members' tastes", () => {
  const runs = [1, 2, 3, 4, 5].map((i) => stretch(`south ${i * 10},0`, { x: i * 10, z: 0 }, 2, 2));
  const list = wallStretchList({ member: true, skill: true, wall: wall({ runs }) }, host({ members: ["Ayla"], feelingOf: () => "loves" }));
  assert.equal(list, "south 10,0 2 long needs 2; south 20,0 2 long needs 2; south 30,0 2 long needs 2; south 40,0 2 long needs 2; ..; Ayla loves building");
});

/** A host whose board holds the given claims. */
const claimedHost = (claims: readonly { x: number; z: number; by: string }[]): WallListHost => wallListHost({ at: { x: 0, z: 0 }, self: "Me", claims, members: [], tastesOf: () => undefined });
const west = stretch("west 1,0", { x: 1, z: 0 }, 6, 6);

test("the claim lookup: another member's claim on a column of the stretch names its holder, the bot's own does not", () => {
  const lookup = claimedHost([{ x: 1, z: 2, by: "Ayla" }, { x: 1, z: 0, by: "Me" }, { x: 90, z: 0, by: "Tom" }]);
  assert.equal(lookup.holderOf(west), "Ayla");
  assert.equal(lookup.holderOf(stretch("west 80,0", { x: 80, z: 0 }, 6, 6)), undefined, "nobody holds it");
  assert.equal(claimedHost([{ x: 1, z: 0, by: "me" }]).holderOf(west), undefined, "its own claim, in another case, is no holder");
});

test("the claim lookup: a claim on either end of a stretch holds it, one just past an end or beside it does not, along x and along z", () => {
  const north = run("north 0,0", "to_build", { from: { x: 0, z: 0 }, to: { x: 5, z: 0 } });
  const cases = [
    { found: west, held: [[1, 0], [1, 5]], free: [[1, -1], [1, 6], [0, 2], [2, 2]] },
    { found: north, held: [[0, 0], [5, 0]], free: [[-1, 0], [6, 0], [2, -1], [2, 1]] },
  ] as const;
  for (const { found, held, free } of cases) {
    const holderAt = ([x, z]: readonly [number, number]) => claimedHost([{ x, z, by: "Ayla" }]).holderOf(found);
    for (const column of held) assert.equal(holderAt(column), "Ayla", `${found.id}: ${column.join(",")}`);
    for (const column of free) assert.equal(holderAt(column), undefined, `${found.id}: ${column.join(",")}`);
  }
});

/** An old stretch of `length` columns along the z axis from its start. */
const old = (id: string, start: { x: number; z: number }, length: number): WallFacts["old"][number] => ({
  id,
  columns: Array.from({ length }, (_, i) => ({ x: start.x, z: start.z + i })),
  cells: [],
});

const oldWall = wall({ closed: true, takeDownDue: true, runs: [run("north 40,12", "standing")], old: [old("old 10,-9", { x: 10, z: -9 }, 7), old("old 10,-2", { x: 10, z: -2 }, 5)] });

test("a closed wall with old stretches the take-down is due for: the hint counts them and names the first; before it is due, none is said", () => {
  assert.deepEqual(text({ member: true, skill: true, wall: oldWall }), ["your village's wall: 2 old stretches to take down (old 10,-9; ..)"]);
  assert.deepEqual(text({ member: true, skill: true, wall: wall({ takeDownDue: true, closed: true, old: [old("old 10,-9", { x: 10, z: -9 }, 1)] }) }), ["your village's wall: 1 old stretch to take down (old 10,-9)"]);
  assert.deepEqual(wallHint({ member: true, skill: true, wall: { ...oldWall, takeDownDue: false } }), []);
  assert.deepEqual(wallHint({ member: true, skill: true, wall: { ...oldWall, old: [] } }), []);
});

test("a gap keeps the wall open and old stretches still due: the hint says old stretches, not 'open'", () => {
  const facts: WallHintFacts = { member: true, skill: true, wall: wall({ takeDownDue: true, runs: [run("north 40,12", "gap")], old: [old("old 10,-9", { x: 10, z: -9 }, 7)] }) };
  assert.deepEqual(text(facts), ["your village's wall: 1 old stretch to take down (old 10,-9)"]);
});

test("a cut gate off the line with old stretches due: both in the one hint and list", () => {
  const facts: WallHintFacts = { member: true, skill: true, wall: wall({ takeDownDue: true, gates: [gate("gate east 10,0", false)], runs: [gateRun("gate east 10,0", 10, 0)], old: [old("old 10,-9", { x: 10, z: -9 }, 7)] }) };
  assert.deepEqual(text(facts), ["your village's wall is open: 1 gate to build (gate east 10,0, needs 1), 1 old stretch to take down (old 10,-9)"]);
  assert.equal(wallStretchList(facts, host()), 'gate east 10,0 1 long needs 1; 1 old stretch to take down with "take_down":true: old 10,-9 7 long');
});

test("the work list names the old stretches to take down with their length and holder, tastes after; before they are due, no list", () => {
  const facts: WallHintFacts = { member: true, skill: true, wall: oldWall };
  // The holder through the board lookup: Tom's claim on the last column of the nearer stretch.
  const { holderOf } = claimedHost([{ x: 10, z: 2, by: "Tom" }]);
  assert.equal(wallStretchList(facts, host({ members: ["Ayla"], feelingOf: () => "loves", holderOf })),
    '2 old stretches to take down with "take_down":true: old 10,-2 5 long, Tom is on it; old 10,-9 7 long; Ayla loves building', "the nearest end first");
  assert.equal(wallStretchList({ ...facts, wall: { ...oldWall, takeDownDue: false } }, host()), undefined);
});

test("at most four of the old stretches are listed, a fifth is '; ..'", () => {
  const olds = [1, 2, 3, 4, 5].map((i) => old(`old ${i * 10},0`, { x: i * 10, z: 0 }, 2));
  const list = wallStretchList({ member: true, skill: true, wall: wall({ takeDownDue: true, closed: true, old: olds }) }, host());
  assert.equal(list, '5 old stretches to take down with "take_down":true: old 10,0 2 long; old 20,0 2 long; old 30,0 2 long; old 40,0 2 long; ..');
});

const memberRow = (id: number, x: number, owner: string) =>plotRow(owner, "home", { x, y: 64, z: 0 }, id, 1, owner !== "Me");

function card(owner: string, feeling: "loves" | "dislikes"): LandCard {
  const tastes = preferencesSchema.parse({ loves: [], likes: [], dislikes: [], hates: [], [feeling]: ["building"] });
  return { owner, dimension: "overworld", door: null, temporary: false, houses: [], plots: [], tastes };
}

test("the work part takes holders, members and tastes from the village's board and rows, in the bot's dimension only", () => {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  assert.deepEqual(board.claimColumns("overworld", [{ x: 1, z: 2 }], "Ayla"), { ok: true });
  assert.deepEqual(board.claimColumns("the_nether", [{ x: 30, z: 2 }], "Tom"), { ok: true });
  board.tell("Ayla", "Me", card("Ayla", "loves"));
  board.tell("Tom", "Me", card("Tom", "dislikes"));
  const member = { member: true, skill: true, wall: wall({ runs: [west, stretch("west 30,0", { x: 30, z: 0 }, 6, 6)] }) };
  const input = { memory: member, board, self: "Me", areas: [memberRow(1, 0, "Me"), memberRow(2, 20, "Ayla"), memberRow(3, 40, "Tom")], at: { x: 0, z: 0 }, dimension: "overworld" };
  assert.deepEqual(wallExtra(input), { wall: "west 1,0 6 long needs 6, Ayla is building it; west 30,0 6 long needs 6; Ayla loves building; Tom dislikes building" });
  assert.deepEqual(wallExtra({ ...input, board: undefined }), { wall: "west 1,0 6 long needs 6; west 30,0 6 long needs 6" }, "no board: no holder, no taste");
  assert.deepEqual(wallExtra({ ...input, memory: { member: false, skill: true, wall: member.wall } }), {});
  assert.deepEqual(wallExtra({ ...input, memory: { member: true, skill: true, wall: wall() } }), {});
});
