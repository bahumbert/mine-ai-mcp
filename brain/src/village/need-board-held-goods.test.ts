// What keeps a taken need of the village board (`need-board.ts`) from its end, or brings it: what lies at the poster's
// feet or in its chest, a side that is not there any more, and a helper that holds the goods and takes no step.
import assert from "node:assert/strict";
import test from "node:test";
import type { Position } from "../runtime-client.ts";
import { bounds, gained, member, minute, needBoard, needDraft, takenByTheo } from "./need-fixtures.test.ts";

test("a taker that leaves ends its need at once: the poster gets one need_over lapsed, the taker is told nothing, and rejoining does not restore it", () => {
  const { b } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Ayla", member());
  const theo = member();
  b.join("Theo", theo);
  b.postNeed(needDraft());
  b.whispered("need-1", ["Ayla", "Theo"]);
  b.takeNeed("need-1", "Theo");
  b.leave("Theo");
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "lapsed" }], "over at once, before any later read");
  assert.deepEqual(finn.lines.filter((event) => event.event === "need_over").map((event) => event.why), ["lapsed"]);
  assert.deepEqual(theo.ended, [], "the leaver is not told its need ended");
  b.join("Theo", member());
  assert.equal(b.openNeed("Finn", "woodcutting"), null);
  assert.equal(b.heldBy("Theo"), 0);
});

test("a taken need ends lapsed once the poster no longer counts its taker a partner, and not while it does", () => {
  for (const partner of [true, false]) {
    const { b } = needBoard();
    const ends: string[] = [];
    b.join("Finn", { stillPartner: () => partner, needEnded: (_need, why) => ends.push(why) });
    b.join("Theo", member());
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.lapse();
    assert.deepEqual(ends, partner ? [] : ["lapsed"], String(partner));
  }
});

/** Finn's need of 4 spruce_log and 2 stone, taken by Theo, who carries it all; `here`: whether the other side's status lists the `away` one. */
function heldByTheo(here: { listed: boolean }, away: "helper" | "asker" = "helper") {
  const made = needBoard();
  const watching = { ...member(), sees: () => here.listed };
  made.b.join("Finn", away === "helper" ? watching : member());
  made.b.join("Theo", away === "asker" ? watching : member());
  made.b.postNeed(needDraft({ to: ["Theo"], items: [...gained("spruce_log", 4), ...gained("stone", 2)] }));
  made.b.whispered("need-1", ["Theo"]);
  made.b.takeNeed("need-1", "Theo");
  made.b.progressNeed("need-1", 6, true);
  return made;
}

test("a helper that holds the goods keeps the need past its quiet clock while it is in the game, and two minutes after it left", async () => {
  const here = { listed: true };
  const { b, clock } = heldByTheo(here);
  await clock.advance(20 * minute);
  assert.notEqual(b.needOf("need-1"), null);
  here.listed = false;
  b.lapse();
  await clock.advance(2 * minute);
  assert.notEqual(b.needOf("need-1"), null, "two minutes: it may still be reconnecting");
  await clock.advance(1);
  assert.equal(b.needOf("need-1"), null);
});

test("a helper that holds the goods ends the need stalled 30 minutes after its last errand step, not before; the asker's receipt of a part is no step", async () => {
  const { b, clock } = needBoard();
  const finn = member();
  b.join("Finn", finn);
  b.join("Theo", member());
  b.postNeed(needDraft({ to: ["Theo"] }));
  b.whispered("need-1", ["Theo"]);
  b.takeNeed("need-1", "Theo");
  b.progressNeed("need-1", 64, true);
  await clock.advance(20 * minute);
  b.progressNeed("need-1", 64, true); // the bound is counted from this step
  await clock.advance(20 * minute);
  b.givenNeed("need-1", "poster", "spruce_log", 1);
  await clock.advance(10 * minute);
  assert.notEqual(b.needOf("need-1"), null, "exactly 30 minutes: still open");
  await clock.advance(1);
  assert.equal(b.needOf("need-1"), null);
  assert.deepEqual(finn.ended, [{ id: "need-1", why: "stalled" }]);
});

for (const { given, undone } of [{ given: 0, undone: true }, { given: 1, undone: false }]) {
  test(`a need ended stalled with ${given} of 4 given ${undone ? "holds back" : "does not hold back"} the next offer`, async () => {
    const { b, clock } = needBoard();
    b.join("Finn", member());
    b.join("Theo", member());
    b.postNeed(needDraft({ to: ["Theo"], items: gained("spruce_log", 4) }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.progressNeed("need-1", 4, true);
    if (given > 0) b.givenNeed("need-1", "taker", "spruce_log", given);
    await clock.advance(30 * minute + 1);
    assert.equal(b.needOf("need-1"), null);
    assert.equal(b.endedLately("Finn", "woodcutting", minute), undone);
  });
}

for (const away of ["helper", "asker"] as const) {
  test(`the ${away} back within two minutes keeps the need, and a later absence is counted from its own start`, async () => {
    const here = { listed: false };
    const { b, clock } = heldByTheo(here, away);
    b.lapse();
    await clock.advance(minute);
    here.listed = true;
    b.lapse();
    await clock.advance(10 * minute);
    here.listed = false;
    b.lapse();
    await clock.advance(2 * minute);
    assert.notEqual(b.needOf("need-1"), null);
    await clock.advance(1);
    assert.equal(b.needOf("need-1"), null);
  });
}

test("what a helper that left had put at the asker's feet is still awaited", async () => {
  const here = { listed: true };
  const { b, clock } = heldByTheo(here);
  b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" } });
  here.listed = false;
  b.lapse();
  await clock.advance(3 * minute);
  assert.notEqual(b.needOf("need-1"), null);
});

for (const { read, finn, theo } of [
  { read: "the taker's status alone", finn: undefined, theo: 7_000 },
  { read: "the newer age, the taker's", finn: 1_000, theo: 7_000 },
  { read: "the newer age, the poster's", finn: 7_000, theo: 1_000 },
]) {
  test(`the life of what lies at the feet is counted on ${read}`, () => {
    const { b } = needBoard();
    b.join("Finn", { ...member(), worldAge: () => finn });
    b.join("Theo", { ...member(), worldAge: () => theo });
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" }, age: 1_000 });
    assert.equal(b.needOf("need-1")!.atFeetSince, undefined);
  });
}

const at = (dimension: string): Position & { dimension: string } => ({ x: 0, y: 64, z: 0, dimension });

// Goods in the overworld, left at age 1000: an age of 7000 read in the nether says nothing of them.
for (const { read, finn, theo, gone } of [
  { read: "not the poster's from the nether", finn: [at("minecraft:the_nether"), 7_000], theo: [at("overworld"), 1_000], gone: false },
  { read: "not the taker's from the nether", finn: [at("overworld"), 1_000], theo: [at("the_nether"), 7_000], gone: false },
  { read: "the one in the goods' dimension, however spelled", finn: [at("overworld"), 7_000], theo: [at("minecraft:the_nether"), 1_000], gone: true },
] as const) {
  test(`the life of what lies at the feet is counted on ${read}`, () => {
    const { b } = needBoard();
    b.join("Finn", { ...member(finn[0]), worldAge: () => finn[1] });
    b.join("Theo", { ...member(theo[0]), worldAge: () => theo[1] });
    b.postNeed(needDraft({ to: ["Theo"] }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: at("minecraft:overworld"), age: 1_000 });
    assert.equal(b.needOf("need-1")!.atFeetSince === undefined, gone);
  });
}

test("an item wholly in the poster's chest is awaited in its bag no more, another of the need still is", () => {
  const { b } = takenByTheo();
  b.storedNeed(b.needOf("need-1")!, { x: 2, y: 64, z: 2, dimension: "minecraft:overworld" }, "spruce_log", 4);
  assert.deepEqual([...b.awaitedBy("Finn").items], ["stone"]);
});

for (const { read, later } of [{ read: "that no status moves on", later: 1_000 }, { read: "that no status reads any more", later: undefined }]) {
  test(`with a world age ${read}, what lies at the feet is given up after 20 real minutes`, async () => {
    const { b, clock } = needBoard();
    const world: { age: number | undefined } = { age: 1_000 };
    b.join("Finn", { ...member(), worldAge: () => world.age });
    b.join("Theo", member());
    // A quiet bound past the backstop, so that no other clock ends the need first.
    b.postNeed(needDraft({ to: ["Theo"], bounds: { ...bounds, quietMs: 60 * minute } }));
    b.whispered("need-1", ["Theo"]);
    b.takeNeed("need-1", "Theo");
    b.leftNeed(b.needOf("need-1")!, "spruce_log", 4, { count: 4, at: { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" }, age: 1_000 });
    world.age = later;
    await clock.advance(20 * minute);
    assert.equal(b.needOf("need-1")!.atFeetSince !== undefined, true);
    await clock.advance(1);
    assert.equal(b.needOf("need-1")!.atFeetSince, undefined);
  });
}
