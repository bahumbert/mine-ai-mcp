import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { CareBook, memberNeedsFor, type CareView } from "./care.ts";
import type { LandCard } from "./card.ts";
import type { NeedTold } from "./needs-told.ts";

const minute = 60_000;
const PAY_BACK = 10 * minute;
const FORGET = 60 * minute;

/** A care book on the shared manual clock: `await clock.advance(ms)` moves its time (monotonic, durations only). */
function book() {
  const clock = createFakeClock({ mode: "manual", startMs: 1_000_000 });
  const care = new CareBook({ payBackMs: PAY_BACK, forgetMs: FORGET, now: clock.now });
  return { care, clock };
}

test("a care hold on a member's family is taken by one carer; the same carer may take it again, another may not while it stands", () => {
  const { care } = book();
  assert.equal(care.hold("Theo", "sword", "Ayla"), true);
  assert.equal(care.hold("Theo", "sword", "Bram"), false);
  assert.equal(care.hold("Theo", "sword", "Ayla"), true);
  assert.equal(care.hold("Theo", "bow", "Bram"), true, "another family of the same member is held apart");
  assert.equal(care.hold("Nia", "sword", "Bram"), true, "another member's family is held apart");
});

test("a care hold expires after payBackMinutes: held one millisecond short of it, free at it", async () => {
  const { care, clock } = book();
  care.hold("Theo", "sword", "Ayla");
  await clock.advance(PAY_BACK - 1);
  assert.equal(care.holderOf("Theo", "sword"), "Ayla");
  assert.equal(care.hold("Theo", "sword", "Bram"), false);
  await clock.advance(1);
  assert.equal(care.holderOf("Theo", "sword"), null);
  assert.equal(care.hold("Theo", "sword", "Bram"), true);
});

test("a care given hides the offer from that carer for offersForgetMinutes, not from another carer", async () => {
  const { care, clock } = book();
  care.given("Ayla", "Theo", "sword");
  assert.equal(care.offeredTo("Ayla", "Theo", "sword"), false);
  assert.equal(care.offeredTo("Bram", "Theo", "sword"), true);
  await clock.advance(FORGET - 1);
  assert.equal(care.offeredTo("Ayla", "Theo", "sword"), false);
  await clock.advance(1);
  assert.equal(care.offeredTo("Ayla", "Theo", "sword"), true);
});

/** A board-like view of one bot's land: its members, their told cards, and whether each is in sight, has an open need or an errand. */
function view(members: Record<string, { needs?: NeedTold[]; posted?: boolean; taking?: boolean; away?: boolean }>, care: CareBook): CareView {
  const cardOf = (_reader: string, owner: string): LandCard | null => {
    const entry = members[owner];
    return entry === undefined ? null : { owner, dimension: "minecraft:overworld", door: { x: 1, y: 64, z: 2 }, temporary: false, houses: [], plots: [], needs: entry.needs ?? [] };
  };
  return {
    care,
    membersOf: () => Object.keys(members),
    cardOf,
    present: (_reader, member) => members[member]?.away !== true,
    postedBy: (name) => members[name]?.posted === true,
    takingFor: (name) => members[name]?.taking === true,
  };
}

const sword: NeedTold = { kind: "weapon", families: ["sword"] };

test("a member's told family is offered to a carer while nothing holds it and the carer gave none lately", () => {
  const { care } = book();
  assert.deepEqual(memberNeedsFor(view({ Theo: { needs: [sword] } }, care), "Ayla"), [{ member: "Theo", kind: "weapon", family: "sword" }]);
});

test("a member with an open need or an errand is offered nothing", () => {
  const { care } = book();
  assert.deepEqual(memberNeedsFor(view({ Theo: { needs: [sword], posted: true } }, care), "Ayla"), []);
  assert.deepEqual(memberNeedsFor(view({ Theo: { needs: [sword], taking: true } }, care), "Ayla"), []);
});

test("a member out of sight is offered nothing, and is offered again once in sight", () => {
  const { care } = book();
  assert.deepEqual(memberNeedsFor(view({ Theo: { needs: [sword], away: true } }, care), "Ayla"), []);
  assert.deepEqual(memberNeedsFor(view({ Theo: { needs: [sword] } }, care), "Ayla").length, 1);
});

test("two carers, one offer after the hold: the holder keeps its offer, the other carer's goes", () => {
  const { care } = book();
  const land = view({ Theo: { needs: [sword] } }, care);
  assert.equal(memberNeedsFor(land, "Ayla").length, 1);
  assert.equal(memberNeedsFor(land, "Bram").length, 1);
  care.hold("Theo", "sword", "Ayla");
  assert.equal(memberNeedsFor(land, "Ayla").length, 1);
  assert.equal(memberNeedsFor(land, "Bram").length, 0);
});

test("a care given lately hides the member's family from that carer only", () => {
  const { care } = book();
  const land = view({ Theo: { needs: [sword] } }, care);
  care.given("Ayla", "Theo", "sword");
  assert.equal(memberNeedsFor(land, "Ayla").length, 0);
  assert.equal(memberNeedsFor(land, "Bram").length, 1);
});

test("the holder's new take renews its hold for another payBackMinutes", async () => {
  const { care, clock } = book();
  care.hold("Theo", "sword", "Ayla");
  await clock.advance(PAY_BACK - 1);
  assert.equal(care.hold("Theo", "sword", "Ayla"), true);
  await clock.advance(PAY_BACK - 1);
  assert.equal(care.holderOf("Theo", "sword"), "Ayla");
  await clock.advance(1);
  assert.equal(care.holderOf("Theo", "sword"), null);
});

test("a release frees the holder's hold only", () => {
  const { care } = book();
  care.hold("Theo", "sword", "Ayla");
  care.release("Theo", "sword", "Bram");
  assert.equal(care.holderOf("Theo", "sword"), "Ayla");
  care.release("theo", "sword", "ayla");
  assert.equal(care.holderOf("Theo", "sword"), null);
});

const bread = (count: number) => [{ item: "bread", count }];
const carerNear = new Set(["ayla"]);
const nothingAwaited = (): number => 0;

test("a care on its way takes what the member gains of it, once, up to its count", () => {
  const { care } = book();
  care.sending("Ayla", "Theo", "bread", 3);
  assert.deepEqual(care.receive("Theo", bread(2), carerNear, nothingAwaited), bread(2));
  assert.deepEqual(care.receive("Theo", bread(5), carerNear, nothingAwaited), bread(1));
  assert.deepEqual(care.receive("Theo", bread(5), carerNear, nothingAwaited), []);
});

test("a care takes no other member's gain, no other item, and nothing while its carer is away", () => {
  const { care } = book();
  care.sending("Ayla", "Theo", "bread", 3);
  assert.deepEqual(care.receive("Nia", bread(3), carerNear, nothingAwaited), []);
  assert.deepEqual(care.receive("Theo", [{ item: "beef", count: 3 }], carerNear, nothingAwaited), []);
  assert.deepEqual(care.receive("Theo", bread(3), new Set(["bram"]), nothingAwaited), []);
  assert.deepEqual(care.receive("Theo", bread(3), carerNear, nothingAwaited), bread(3));
});

test("a care takes only what the carer's trades with the member do not still await", () => {
  const { care } = book();
  care.sending("Ayla", "Theo", "bread", 5);
  const awaited = (carer: string, item: string): number => (carer === "Ayla" && item === "bread" ? 3 : 0);
  assert.deepEqual(care.receive("Theo", bread(2), carerNear, awaited), []);
  assert.deepEqual(care.receive("Theo", bread(5), carerNear, awaited), bread(2));
});

test("a settled care keeps only its care part, and a care of none is dropped", () => {
  const { care } = book();
  care.sending("Ayla", "Theo", "bread", 5)(2);
  assert.deepEqual(care.receive("Theo", bread(5), carerNear, nothingAwaited), bread(2));
  care.sending("Ayla", "Theo", "bread", 5)(0);
  assert.deepEqual(care.receive("Theo", bread(5), carerNear, nothingAwaited), []);
});

test("what the member took before the give settled counts against its care part", () => {
  const { care } = book();
  const settle = care.sending("Ayla", "Theo", "bread", 5);
  assert.deepEqual(care.receive("Theo", bread(2), carerNear, nothingAwaited), bread(2));
  settle(3);
  assert.deepEqual(care.receive("Theo", bread(5), carerNear, nothingAwaited), bread(1));
});

test("a settled care is waited for one minute, a give not yet settled for payBackMinutes", async () => {
  const { care, clock } = book();
  care.sending("Ayla", "Theo", "bread", 3)(3);
  await clock.advance(minute - 1);
  assert.deepEqual(care.receive("Theo", bread(1), carerNear, nothingAwaited), bread(1));
  await clock.advance(1);
  assert.deepEqual(care.receive("Theo", bread(1), carerNear, nothingAwaited), []);
  care.sending("Ayla", "Theo", "bread", 3);
  await clock.advance(PAY_BACK - 1);
  assert.deepEqual(care.receive("Theo", bread(1), carerNear, nothingAwaited), bread(1));
  await clock.advance(1);
  assert.deepEqual(care.receive("Theo", bread(1), carerNear, nothingAwaited), []);
});
