// get_items with what a player lent in chat, which names no chest (spec 2026-12-23-collab-s2a-chests D10, plan Task 20).
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { ChestBoard } from "../relations/chest-board.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { carriedOf, claimRow, claimWorld, DOOR, granted, IN_HOUSE, MALLORYS, ON_PLOT, onContainer, opened, playerLeave, SIX_MORE, type ClaimWorld } from "./claim-chest-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const bread = (count: number) => [{ item: "bread", count }];

async function get(world: ClaimWorld, board: ChestBoard, count: number, extra: Partial<SkillContext> = {}): Promise<SkillResult> {
  const step = { skill: "get_items" as const, items: bread(count) };
  return runStep(step, contextFor(world.runtime, { self: "Tester", chestBoard: board, ...extra }));
}

const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);
const tools = (world: ClaimWorld): string[] => world.runtime.submitted.map((call) => call.tool);
const taken = (board: ChestBoard) => board.loansTo("Tester").flatMap((loan) => [...loan.taken]);
/** The count each withdraw asked for, in order. */
const withdrawn = (world: ClaimWorld) => world.runtime.submitted.filter(({ tool, input }) => tool === "use_container" && input.operation === "withdraw")
  .map(({ input }) => (input.items as { count: number }[])[0]!.count);

/** Theo lent `allowed` bread; his house chest holds `inHouse`, the one on his plot `onPlot`; Mallory's chest holds 9. */
function lent(allowed: number, inHouse: number, onPlot: number) {
  const world = claimWorld([{ at: IN_HOUSE, holds: { bread: inHouse } }, { at: ON_PLOT, holds: { bread: onPlot } }, { at: MALLORYS, holds: { bread: 9 } }]);
  granted(world.runtime, { bread: allowed });
  return { world, board: playerLeave("Tester", bread(allowed)) };
}

test("a player's take grant: get_items walks to the claim, looks into their chests only and takes up to what remains", async () => {
  const { world, board } = lent(3, 2, 5);
  const result = await get(world, board, 8);
  assert.equal(world.runtime.submitted[0]?.tool, "navigate", "the walk comes first: the claim is not loaded from where it starts");
  assert.deepEqual([world.runtime.submitted[0]!.input.x, world.runtime.submitted[0]!.input.z], [DOOR.x, DOOR.z]);
  assert.deepEqual(opened(world.runtime).filter(([, x]) => x === MALLORYS.x), [], "another owner's chest on the same plot is not touched");
  assert.deepEqual(opened(world.runtime).filter(([operation]) => operation === "withdraw"), [["withdraw", IN_HOUSE.x, IN_HOUSE.z], ["withdraw", ON_PLOT.x, ON_PLOT.z]]);
  assert.deepEqual(withdrawn(world), [2, 1], "3 granted over two chests, never more");
  assert.match(detailOf(result), /took 2 bread from the chest at x=\d+ y=64 z=0 lent by "Theo"; took 1 bread from the chest at x=45 y=64 z=-2 lent by "Theo"/u);
  assert.deepEqual(taken(board), [["bread", 3]]);
  assert.equal(board.takeHelped("Tester").length, 1, "the first use of the yes is a help");
  // A player has no record of its own to write and charges nothing on the board.
  assert.deepEqual([board.takeReports("Theo"), board.takenFrom("Theo"), board.takeLent("Theo", monotonicNow() + 600_000, 600_000)], [[], [], []]);
});

test("a take grant that allows less than the leave on the board bounds the ask: the chest is not asked for more", async () => {
  const world = claimWorld([{ at: IN_HOUSE, holds: { bread: 9 } }]);
  granted(world.runtime, { bread: 3 });
  const result = await get(world, playerLeave("Tester", bread(8)), 8);
  assert.deepEqual(withdrawn(world), [3]);
  assert.match(detailOf(result), /^took 3 bread from the chest at x=40 y=64 z=0 lent by "Theo"; /u);
  assert.deepEqual(world.held.get(`${IN_HOUSE.x},${IN_HOUSE.y},${IN_HOUSE.z}`), new Map([["bread", 6]]));
});

test("after a take cut short, the next get_items takes only what the grant still allows; once all is taken it walks to no claim", async () => {
  const { world, board } = lent(3, 2, 5);
  const stop = new AbortController();
  const submit = world.runtime.submit.bind(world.runtime);
  world.runtime.submit = (tool, input) => {
    const state = submit(tool, input);
    if (input.operation === "withdraw") void state.then(() => stop.abort());
    return state;
  };
  await get(world, board, 8, { signal: stop.signal });
  assert.deepEqual(withdrawn(world), [2]);
  world.runtime.submit = submit;
  await get(world, board, 8);
  assert.deepEqual(withdrawn(world), [2, 1]);
  const before = world.runtime.submitted.length;
  await get(world, board, 8);
  assert.deepEqual(world.runtime.submitted.slice(before).filter((call) => call.tool === "use_container"), []);
});

test("a player's stop between two chests ends the take there, before the grant is revoked", async () => {
  const { world, board } = lent(3, 2, 5);
  const moved = world.runtime.succeedEffects.use_container!;
  world.runtime.succeedEffects.use_container = (input) => {
    moved(input);
    board.stop("Theo", "Tester");
  };
  await get(world, board, 3);
  assert.deepEqual(withdrawn(world), [2]);
});

const looks = (world: ClaimWorld) => opened(world.runtime).filter(([operation]) => operation === "inspect").length;
const playerGone = (world: ClaimWorld) => () => { world.runtime.snapshot = { ...world.runtime.snapshot, players: [] }; };

test("a player's stop after the first look: no other chest of theirs is opened, and said", async () => {
  const { world, board } = lent(3, 2, 5);
  onContainer(world.runtime, "inspect", 1, () => void board.stop("Theo", "Tester"));
  const result = await get(world, board, 3);
  assert.equal(looks(world), 1);
  assert.deepEqual(withdrawn(world), []);
  assert.match(detailOf(result), /"Theo" took back what they lent you: nothing more is taken from their chests; ask_chest asks again/u);
});

test("a player who leaves once their chests were looked into has nothing taken, and said", async () => {
  const { world, board } = lent(3, 2, 5);
  onContainer(world.runtime, "inspect", 2, playerGone(world));
  const result = await get(world, board, 3);
  assert.deepEqual(withdrawn(world), []);
  assert.match(detailOf(result), /"Theo" is not in the game: their chests are left alone/u);
});

test("seven chests of theirs: the seventh is opened too", async () => {
  const world = claimWorld([...SIX_MORE, IN_HOUSE].map((at) => ({ at, holds: {} })).concat([{ at: ON_PLOT, holds: { bread: 5 } }]));
  granted(world.runtime, { bread: 3 });
  const result = await get(world, playerLeave("Tester", bread(3)), 3);
  assert.equal(looks(world), 8);
  assert.deepEqual(withdrawn(world), [3], detailOf(result));
});

test("the two halves of a double chest are one store: what it holds is counted once", async () => {
  const { world, board } = lent(3, 2, 5);
  const half = { x: IN_HOUSE.x + 1, y: 64, z: 0 };
  world.runtime.world.set(`${half.x},64,0`, "chest");
  const whole = world.held.get(`${IN_HOUSE.x},64,0`)!;
  world.held.set(`${half.x},64,0`, whole);
  world.doubles.add(`${IN_HOUSE.x},64,0`).add(`${half.x},64,0`);
  await get(world, board, 3);
  assert.deepEqual(opened(world.runtime).filter(([operation]) => operation === "withdraw").map(([, x]) => x), [IN_HOUSE.x, ON_PLOT.x]);
  assert.deepEqual(taken(board), [["bread", 3]]);
});

test("an item asked twice is looked for in all", async () => {
  const { world, board } = lent(5, 3, 2);
  await runStep({ skill: "get_items", items: [...bread(2), ...bread(3)] }, contextFor(world.runtime, { self: "Tester", chestBoard: board }));
  assert.deepEqual(withdrawn(world), [3, 2]);
});

test("a chest of its own that holds what is asked is enough: no walk to the player's claim", async () => {
  const { world, board } = lent(3, 2, 5);
  world.runtime.queryBotData = async (sql) => {
    if (sql.includes("FROM chest_grants")) return world.runtime.chestGrantRows;
    if (sql.includes("FROM observed_claims")) return world.claims;
    if (sql.includes("FROM placed_containers")) return [];
    return sql.includes("observed_container_items") ? [[2, 64, 0, "chest", "bread", 8]] : [];
  };
  await get(world, board, 3);
  assert.equal(tools(world).includes("navigate"), false);
  assert.deepEqual(opened(world.runtime), [["withdraw", 2, 0]]);
});

/** A chest of its own, farther from where the bot starts than Theo's house chest, holding `bread`; the known-stock read answers it. */
const OWN = { x: 60, y: 64, z: 0 };
function besideOwnChest(bread: number) {
  const world = claimWorld([{ at: IN_HOUSE, holds: { bread: 5 } }, { at: OWN, holds: { bread } }]);
  granted(world.runtime, { bread: 3 });
  const read = world.runtime.queryBotData;
  world.runtime.queryBotData = async (sql) => sql.includes("observed_container_items") ? [[OWN.x, OWN.y, OWN.z, "chest", "bread", bread]] : read(sql);
  return { world, board: playerLeave("Tester", [{ item: "bread", count: 3 }]) };
}

test("its own chest comes before a nearer lent one: the lent one gives only the rest", async () => {
  const { world, board } = besideOwnChest(1);
  await get(world, board, 3);
  assert.deepEqual(opened(world.runtime).filter(([operation]) => operation === "withdraw"), [["withdraw", OWN.x, 0], ["withdraw", IN_HOUSE.x, 0]]);
  assert.deepEqual(withdrawn(world), [1, 2]);
});

test("goods it asked back are looked for and taken though its own chest covers the count", async () => {
  const { world, board } = besideOwnChest(8);
  board.ask("Theo", "Tester")!.back = true;
  await get(world, board, 3);
  assert.deepEqual(opened(world.runtime).filter(([operation]) => operation === "withdraw"), [["withdraw", IN_HOUSE.x, 0]]);
});

test("a player's yes to an ask back: get_items takes the goods and nothing is left recorded", async () => {
  const { world, board } = besideOwnChest(8);
  board.left.put({ owner: "Theo", asker: "Tester", dimension: "overworld" }, { ...IN_HOUSE, blockName: "chest" }, [{ item: "bread", count: 3 }], "2026-12-24T10:00:00.000Z");
  board.ask("Theo", "Tester")!.back = true;
  await get(world, board, 3);
  assert.deepEqual(board.left.by("Tester", "overworld"), []);
});

/** Each way the claim gives nothing: what is said, and the next action from there. */
const NOTHING: readonly { title: string; arrange: (world: ClaimWorld) => void; said: RegExp; walks: boolean }[] = [
  { title: "no claim of theirs is known", arrange: (world) => { world.claims = []; }, said: /you know no claim of "Theo" here: their chests cannot be found; do without their chests/u, walks: false },
  { title: "the player left the game", arrange: (world) => { world.runtime.snapshot = { ...world.runtime.snapshot, players: [] }; }, said: /"Theo" is not in the game: their chests are left alone; try again when they are back/u, walks: false },
  { title: "no chest stands in the claim", arrange: (world) => { world.runtime.world.clear(); }, said: /you found no chest of "Theo"'s at their claim at x=40 y=64 z=-2; do without their chests/u, walks: true },
  { title: "the claim is still not loaded on arrival", arrange: (world) => { world.runtime.walkOnNavigate = false; }, said: /"Theo"'s claim at x=40 y=64 z=-2 is not loaded: go_to it, then try again/u, walks: true },
  { title: "the walk there fails", arrange: (world) => { world.runtime.failures.navigate = "[NAVIGATION_STOPPED] no way"; }, said: /could not walk to "Theo"'s claim at x=40 y=64 z=-2: \[NAVIGATION_STOPPED\] no way; go_to it, then try again/u, walks: true },
  { title: "the claim is too far", arrange: (world) => { world.claims = [claimRow("Theo", { x: 2000, y: 63, z: 0 }, { x: 2004, y: 66, z: 4 }, { x: 2002, y: 64, z: 0 })]; }, said: /"Theo"'s claim at x=2002 y=64 z=0 is more than 1024 blocks off: go_to it first/u, walks: false },
  { title: "their chests hold none of it", arrange: (world) => { for (const chest of world.held.values()) chest.clear(); }, said: /"Theo"'s chests hold no bread now; do without their chests/u, walks: true },
];

for (const { title, arrange, said, walks } of NOTHING) {
  test(`a player's take grant when ${title}: said, nothing taken from a chest, today's fetch and the next call run`, async () => {
    const { world, board } = lent(3, 2, 5);
    arrange(world);
    const result = await get(world, board, 3);
    assert.match(detailOf(result), said);
    assert.equal(tools(world).includes("navigate"), walks);
    assert.deepEqual(withdrawn(world), []);
    assert.deepEqual(taken(board), []);
    // Today's fetch gathered it.
    assert.equal(carriedOf(world.runtime, "bread"), 3, detailOf(result));
    // It was left free: the next step runs.
    const next = await runStep({ skill: "go_to", x: 0, z: 0 }, contextFor(world.runtime, { self: "Tester" }));
    assert.equal(next.status, world.runtime.failures.navigate === undefined ? "done" : "failed", detailOf(next));
  });
}

test("a chest of theirs that cannot be opened is said, and the next one is looked into", async () => {
  const { world, board } = lent(3, 2, 5);
  world.runtime.failNext.use_container = { error: useContainerOutcomes.openFailed("it is locked") };
  const result = await get(world, board, 3);
  assert.match(detailOf(result), /could not look into the chest at x=\d+ y=64 z=-?\d+ of "Theo"'s: \[CONTAINER_OPEN_FAILED\].*; try it again later/u);
  assert.equal(withdrawn(world).length, 1, detailOf(result));
});

/** What may happen while the bot is on its way: the player's words reach the board, its minutes end the grant's rows, its claim goes. */
const ON_THE_WAY: readonly { title: string; happens: (world: ClaimWorld, board: ChestBoard) => void; said: RegExp }[] = [
  { title: "takes its claim away", happens: (world) => { world.claims = []; }, said: /"Theo"'s claim at x=40 y=64 z=-2 is gone: what stood there is not theirs to lend now; do without their chests/u },
  { title: "says stop",happens: (_world, board) => void board.stop("Theo", "Tester"), said: /"Theo" took back what they lent you: nothing more is taken/u },
  { title: "lends for minutes that end", happens: (world) => { world.runtime.chestGrantRows = [["bread", 3, "2000-01-01T00:00:00.000Z"]]; }, said: /what "Theo" lent you has ended or is not recorded yet/u },
  { title: "leaves the game", happens: (world) => { world.runtime.snapshot = { ...world.runtime.snapshot, players: [] }; }, said: /"Theo" is not in the game: their chests are left alone/u },
];

for (const { title, happens, said } of ON_THE_WAY) {
  test(`a player who ${title} while the bot walks to the claim: nothing is opened, and said`, async () => {
    const { world, board } = lent(3, 2, 5);
    world.runtime.durations.navigate = 2;
    world.runtime.succeedEffects.navigate = () => happens(world, board);
    const result = await get(world, board, 3);
    assert.match(detailOf(result), said);
    assert.deepEqual(opened(world.runtime), []);
  });
}

test("a grant not written yet: said, no walk", async () => {
  const { world, board } = lent(3, 2, 5);
  world.runtime.chestGrantRows = [];
  const result = await get(world, board, 3);
  assert.match(detailOf(result), /what "Theo" lent you has ended or is not recorded yet/u);
  assert.equal(tools(world).includes("navigate"), false);
});

for (const [tool, when] of [["navigate", "on the way to the claim"], ["use_container", "during a look into their chest"]] as const) {
  test(`a reflex that takes the body ${when} ends the step, and get_items again takes`, async () => {
    const { world, board } = lent(3, 2, 5);
    world.runtime.failNext[tool] = { error: "cancelled by a reflex", status: "cancelled" };
    const cut = await get(world, board, 3);
    assert.equal(cut.status, "failed");
    assert.match(detailOf(cut), /cancelled by a reflex \(the body was taken: a reflex or an event cut it short; send get_items again when it is over\)/u);
    assert.deepEqual(withdrawn(world), []);
    await get(world, board, 3);
    assert.deepEqual(withdrawn(world), [2, 1]);
  });
}

/** The words of a hide that ran out with the threat still near (`HELD_BY_THREAT_WORDS`, src/survival/state/request-stall.ts). */
const SPENT_HOLD = "[HOSTILE_CONTACT] hide response for pillager#7: the 90-second hold ran out; the threat still prevents leaving cover.";

for (const [tool, sent] of [["navigate", ["navigate"]], ["use_container", ["navigate", "use_container"]]] as const) {
  test(`a spent hold at the ${tool} of a look for their chests ends the fetch with its words: no other chest is looked into and nothing is gathered`, async () => {
    const { world, board } = lent(3, 2, 5);
    world.runtime.failNext[tool] = { error: SPENT_HOLD };
    const held = await get(world, board, 3);
    assert.deepEqual(held, { status: "failed", detail: SPENT_HOLD });
    assert.deepEqual(tools(world), sent);
    await get(world, board, 3);
    assert.deepEqual(withdrawn(world), [2, 1], "the next get_items takes");
  });
}

for (const tool of ["navigate", "use_container"] as const) {
  test(`a stop during the ${tool} of a look for their chests ends the step with nothing taken`, async () => {
    const { world, board } = lent(3, 2, 5);
    const stop = new AbortController();
    const submit = world.runtime.submit.bind(world.runtime);
    world.runtime.submit = (sent, input) => {
      if (sent === tool) stop.abort();
      return submit(sent, input);
    };
    assert.deepEqual(await get(world, board, 3, { signal: stop.signal }), { status: "stopped" });
    assert.deepEqual(opened(world.runtime).filter(([operation]) => operation === "withdraw"), []);
  });
}
