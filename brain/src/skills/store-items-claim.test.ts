// store_items with a put leave a player gave in chat, which names no chest (spec 2026-12-23-collab-s2a-chests D10, D11, plan Task 20).
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { stepSchema } from "../actions.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { ChestBoard } from "../relations/chest-board.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { transfersOf } from "../testing-containers.ts";
import { carriedOf, claimWorld, granted, IN_HOUSE, MALLORYS, ON_PLOT, onContainer, opened, playerLeave, SIX_MORE, type ClaimWorld } from "./claim-chest-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const COBBLE = (count: number) => ({ name: "cobblestone", count });
const leftAtTheos = (board: ChestBoard) => board.left.by("Ayla", "overworld").map(({ owner, item, count }) => [owner, item, count]);

async function store(world: ClaimWorld, board: ChestBoard, extra: Partial<SkillContext> = {}): Promise<SkillResult> {
  const step = stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }] });
  return runStep(step, contextFor(world.runtime, { self: "Ayla", home: () => null, chestBoard: board, ...extra }));
}

const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);
const deposits = (world: ClaimWorld) => world.runtime.submitted.filter(({ tool, input }) => tool === "use_container" && input.operation === "deposit")
  .map(({ input }) => [input.x, input.z, (input.items as { count: number }[]).map(({ count }) => count)]);

/** Theo lets Ayla put `allowed` cobblestone in; Ayla carries 8; Mallory's chest stands on Theo's plot. */
function letIn(allowed: number) {
  const world = claimWorld([{ at: IN_HOUSE, holds: {} }, { at: ON_PLOT, holds: {} }, { at: MALLORYS, holds: {} }], [COBBLE(8)]);
  granted(world.runtime, { cobblestone: allowed });
  return { world, board: playerLeave("Ayla", [{ item: "cobblestone", count: allowed }], "put") };
}

test("a player's put leave: store_items walks to the claim and puts what the leave allows in their chests only", async () => {
  const { world, board } = letIn(3);
  const result = await store(world, board);
  assert.equal(world.runtime.submitted[0]?.tool, "navigate", "the walk comes first: the claim is not loaded from where it starts");
  assert.deepEqual(opened(world.runtime).filter(([, x]) => x === MALLORYS.x), [], "another owner's chest on the same plot is not touched");
  assert.deepEqual(deposits(world).map(([, , counts]) => counts), [[3]]);
  assert.equal(carriedOf(world.runtime, "cobblestone"), 5);
  assert.match(detailOf(result), /put 3 cobblestone in "Theo"'s chest at x=\d+ y=64 z=-?\d+/u);
  assert.deepEqual(board.loansTo("Ayla").flatMap((loan) => [...loan.taken]), [["cobblestone", 3]]);
  assert.deepEqual([board.takeReports("Theo"), board.takenFrom("Theo"), board.takeLent("Theo", monotonicNow() + 600_000, 600_000)], [[], [], []]);
  // The leave is used up: the next store walks to no claim.
  const before = world.runtime.submitted.length;
  await store(world, board);
  assert.deepEqual(world.runtime.submitted.slice(before), []);
});

const REFUSED = useContainerOutcomes.openFailed("it is locked");
/** The next deposit is refused: the look on the way arrives. */
const refuseDeposit = (world: ClaimWorld) => () => { world.runtime.failNext.use_container = { error: REFUSED }; };

test("a put leave lowered during the step bounds what the next chest takes, though the grant rows allow more", async () => {
  const { world, board } = letIn(8);
  onContainer(world.runtime, "deposit", 1, () => {
    refuseDeposit(world)();
    board.allow("Theo", "Ayla", [{ item: "cobblestone", count: 3 }]);
  });
  await store(world, board);
  assert.deepEqual(deposits(world).map(([, , counts]) => counts), [[8], [3]]);
  assert.equal(carriedOf(world.runtime, "cobblestone"), 5);
});

test("a put grant that allows less than the leave on the board bounds the deposit: the chest is not asked for more", async () => {
  const world = claimWorld([{ at: IN_HOUSE, holds: {} }], [COBBLE(8)]);
  granted(world.runtime, { cobblestone: 3 }, "put");
  const result = await store(world, playerLeave("Ayla", [{ item: "cobblestone", count: 8 }], "put"));
  assert.deepEqual(deposits(world).map(([, , counts]) => counts), [[3]]);
  assert.equal(carriedOf(world.runtime, "cobblestone"), 5, detailOf(result));
});

test("a refused put in one of their chests is said, and the next one takes it", async () => {
  const { world, board } = letIn(8);
  onContainer(world.runtime, "deposit", 1, refuseDeposit(world));
  const result = await store(world, board);
  assert.equal(deposits(world).length, 2);
  assert.ok(detailOf(result).includes(`could not put into "Theo"'s chest at`), detailOf(result));
  assert.equal(carriedOf(world.runtime, "cobblestone"), 0, detailOf(result));
});

test("a player who leaves between two chests: nothing more is put, and said", async () => {
  const { world, board } = letIn(8);
  onContainer(world.runtime, "deposit", 1, () => {
    refuseDeposit(world)();
    world.runtime.snapshot = { ...world.runtime.snapshot, players: [] };
  });
  const result = await store(world, board);
  assert.equal(opened(world.runtime).filter(([operation]) => operation === "inspect").length, 1);
  assert.match(detailOf(result), /"Theo" is not in the game: their chests are left alone/u);
});

test("seven chests of theirs that take nothing: the eighth is tried too", async () => {
  const world = claimWorld([...SIX_MORE, IN_HOUSE, ON_PLOT].map((at) => ({ at, holds: {} })), [COBBLE(8)]);
  granted(world.runtime, { cobblestone: 8 });
  const submit = world.runtime.submit.bind(world.runtime);
  world.runtime.submit = (tool, input) => {
    if (input.operation === "deposit" && input.x !== ON_PLOT.x) refuseDeposit(world)();
    return submit(tool, input);
  };
  await store(world, playerLeave("Ayla", [{ item: "cobblestone", count: 8 }], "put"));
  assert.equal(deposits(world).length, 8);
  assert.equal(carriedOf(world.runtime, "cobblestone"), 0);
});

/** Each way the claim takes nothing: what is said, and that the bot goes on with what it carries. */
const NOTHING: readonly { title: string; arrange: (world: ClaimWorld, board: ChestBoard) => void; said: RegExp }[] = [
  { title: "no chest stands in the claim", arrange: (world) => { world.runtime.world.clear(); }, said: /you found no chest of "Theo"'s at their claim/u },
  { title: "the player says stop on the way", arrange: (world, board) => { world.runtime.durations.navigate = 2; world.runtime.succeedEffects.navigate = () => void board.stop("Theo", "Ayla"); }, said: /"Theo" took back their leave: nothing more is put there; ask_chest asks again/u },
];

for (const { title, arrange, said } of NOTHING) {
  test(`a player's put leave when ${title}: said, nothing put, and the bot goes on`, async () => {
    const { world, board } = letIn(3);
    arrange(world, board);
    const result = await store(world, board);
    assert.match(detailOf(result), said);
    assert.deepEqual(deposits(world), []);
    assert.equal(carriedOf(world.runtime, "cobblestone"), 8);
    const next = await runStep({ skill: "go_to", x: 0, z: 0 }, contextFor(world.runtime, { self: "Ayla" }));
    assert.equal(next.status, "done", detailOf(next));
  });
}

test("a leave whose minutes end while the bot walks to the claim, or that is not written yet: said, nothing put", async () => {
  const { world, board } = letIn(3);
  world.runtime.succeedEffects.navigate = () => { world.runtime.chestGrantRows = []; };
  assert.match(detailOf(await store(world, board)), /what "Theo" let you put in their chests has ended or is not recorded yet: nothing more is put there; send the same store_items step again shortly/u);
  assert.deepEqual(deposits(world), []);
  const before = world.runtime.submitted.length;
  assert.match(detailOf(await store(world, board)), /has ended or is not recorded yet/u);
  assert.deepEqual(world.runtime.submitted.slice(before), [], "no row: no walk");
});

test("nothing carried that the leave names: no walk to their claim", async () => {
  const { world, board } = letIn(3);
  world.runtime.snapshot = { ...world.runtime.snapshot, inventory: [{ name: "dirt", count: 4 }] };
  await store(world, board);
  assert.deepEqual(world.runtime.submitted, []);
});

test("a body taken on the way to their claim ends the store, and store_items again puts", async () => {
  const { world, board } = letIn(3);
  world.runtime.failNext.navigate = { error: "cancelled by a reflex", status: "cancelled" };
  const cut = await store(world, board);
  assert.equal(cut.status, "failed");
  assert.match(detailOf(cut), /cancelled by a reflex \(the body was taken: a reflex or an event cut it short; send store_items again when it is over\)/u);
  assert.deepEqual(deposits(world), []);
  await store(world, board);
  assert.equal(carriedOf(world.runtime, "cobblestone"), 5);
});

test("a stop on the way to their claim ends the store with nothing put", async () => {
  const { world, board } = letIn(3);
  const stop = new AbortController();
  world.runtime.succeedEffects.navigate = () => stop.abort();
  assert.deepEqual(await store(world, board, { signal: stop.signal }), { status: "stopped" });
  assert.deepEqual(deposits(world), []);
});

/** A deposit that empties the bag of the cobblestone and ends as `failure` says. */
const depositEndsAs = (world: ClaimWorld, failure: NonNullable<ClaimWorld["runtime"]["failNext"]["use_container"]>) => () => {
  world.runtime.failNext.use_container = { ...failure, effect: () => world.runtime.addItem("cobblestone", -8) };
};

test("what a put leave put in is kept as left by the runtime's count, never by what left the bag", async () => {
  const counted = letIn(3);
  const journal: unknown[] = [];
  await store(counted.world, counted.board, { journal: (event) => journal.push(event) });
  assert.deepEqual(leftAtTheos(counted.board), [["Theo", "cobblestone", 3]]);
  assert.deepEqual(journal, [{ kind: "chest_left", owner: "Theo", items: [{ item: "cobblestone", count: 3 }], back: false }]);
  const ends = [
    { name: "a death during the deposit", error: "[ACTION_CANCELLED] you died", status: "cancelled" as const },
    { name: "a count the server never confirmed", error: useContainerOutcomes.unansweredClick, status: "partial" as const, result: transfersOf([{ item: "cobblestone", requested: 3, transferred: 3 }]) },
  ];
  for (const { name, ...failure } of ends) {
    const { world, board } = letIn(3);
    onContainer(world.runtime, "deposit", 1, depositEndsAs(world, failure));
    await store(world, board);
    assert.deepEqual(leftAtTheos(board), [], name);
  }
});
