import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import { persistentBotData, temporaryBotData } from "../test-support/bot-data.js";
import {
  openGrants,
  reserveGrant,
  returnGrant,
  revokeGrants,
  setGrant,
  spendGrant,
} from "./operations/chest-grants.js";

const START_MS = Date.UTC(2026, 11, 23, 12, 0, 0);
const MINUTE_MS = 60_000;

function clockAt(): ReturnType<typeof createFakeClock> {
  return createFakeClock({ mode: "manual", startMs: START_MS });
}

test("a reserve takes every item or none: a short item refuses the whole grant and names what is left", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }, { itemName: "apple", count: 2 }], clock.now() + MINUTE_MS);

  const short = await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 2 }, { itemName: "apple", count: 3 }], clock.now());
  assert.deepEqual(short, { ok: false, left: [{ itemName: "apple", remaining: 2 }] });
  assert.deepEqual((await openGrants(data, "ayla", clock.now())).map((row) => [row.itemName, row.remaining]), [["apple", 2], ["bread", 3]]);

  const whole = await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }, { itemName: "apple", count: 2 }], clock.now());
  assert.equal(whole.ok, true);
  assert.equal(await openGrants(data, "ayla", clock.now()).then((rows) => rows.length), 0);
});

test("a grant is open until its end time: one millisecond before it serves, at the end time it is refused", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;
  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }], endsAt);

  await clock.advance(MINUTE_MS - 1);
  assert.equal((await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 1 }], clock.now())).ok, true);

  await clock.advance(1);
  assert.deepEqual(
    await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 1 }], clock.now()),
    { ok: false, left: [{ itemName: "bread", remaining: 0 }] },
  );
  assert.deepEqual(await openGrants(data, "ayla", clock.now()), []);
});

test("a return adds back to the live row, and a return to a replaced or revoked id changes nothing", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;

  const [oldId] = await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }], endsAt);
  const taken = await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 2 }], clock.now());
  assert.equal(taken.ok, true);
  assert.deepEqual(taken.ok ? taken.ids : [], [oldId]);

  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 5 }], endsAt);
  await returnGrant(data, oldId, 2);
  const replaced = await openGrants(data, "ayla", clock.now());
  assert.deepEqual(replaced.map((row) => [row.itemName, row.remaining]), [["bread", 5]]);

  await returnGrant(data, replaced[0].grantId, 1);
  assert.deepEqual((await openGrants(data, "ayla", clock.now())).map((row) => row.remaining), [6]);

  await revokeGrants(data, "ayla", "theo");
  await returnGrant(data, replaced[0].grantId, 4);
  assert.deepEqual(await openGrants(data, "ayla", clock.now()), []);
});

test("a setGrant leaves other owners' grants alone, and a revoke ends every grant of that owner only", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;

  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 4 }], endsAt);
  await setGrant(data, "ayla", "dirk", "take", [{ itemName: "bread", count: 1 }], endsAt);
  assert.deepEqual(
    (await openGrants(data, "ayla", clock.now())).map((row) => [row.owner, row.itemName, row.remaining]),
    [["dirk", "bread", 1], ["theo", "bread", 4]],
  );

  await revokeGrants(data, "ayla", "theo");
  assert.deepEqual((await openGrants(data, "ayla", clock.now())).map((row) => row.owner), ["dirk"]);
});

test("a grant of a persistent file is still there after the store is closed and opened again", async (t) => {
  const store = persistentBotData(t);
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;

  const first = store.open("chest-grants-reopen");
  await setGrant(first, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }], endsAt);
  await first.close();

  const second = store.open("chest-grants-reopen");
  assert.deepEqual(
    (await openGrants(second, "ayla", clock.now())).map((row) => [row.owner, row.itemName, row.remaining]),
    [["theo", "bread", 3]],
  );
});

test("a reserve answers what each row allowed before it, and a spend takes more off that row, never below zero", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;
  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 10 }], endsAt);
  const remaining = async () => (await openGrants(data, "ayla", clock.now())).map((row) => row.remaining);

  const taken = await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }], clock.now());
  if (!taken.ok) assert.fail("the reserve of 3 of 10 is refused");
  assert.deepEqual(taken.allowed, [10]);

  await spendGrant(data, taken.ids[0]!, 5);
  assert.deepEqual(await remaining(), [2]);
  await spendGrant(data, taken.ids[0]!, 5);
  assert.deepEqual(await remaining(), []);

  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 4 }], endsAt);
  await spendGrant(data, taken.ids[0]!, 4);
  assert.deepEqual(await remaining(), [4], "a replaced row's id changes nothing");
  const [current] = await openGrants(data, "ayla", clock.now());
  await revokeGrants(data, "ayla", "theo");
  await spendGrant(data, current!.grantId, 1);
  assert.deepEqual(await remaining(), []);
  await assert.rejects(spendGrant(data, current!.grantId, -1), TypeError);
});

test("two bots on one file do not share their grants", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }], clock.now() + MINUTE_MS);

  assert.deepEqual(await openGrants(data, "dirk", clock.now()), []);
  assert.deepEqual(
    await reserveGrant(data, "dirk", "theo", "take", [{ itemName: "bread", count: 1 }], clock.now()),
    { ok: false, left: [{ itemName: "bread", remaining: 0 }] },
  );
  assert.equal((await openGrants(data, "ayla", clock.now())).length, 1);
});

test("a take grant never serves a put, and a put grant never serves a take", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;
  await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 3 }], endsAt);

  assert.deepEqual(
    await reserveGrant(data, "ayla", "theo", "put", [{ itemName: "bread", count: 1 }], clock.now()),
    { ok: false, left: [{ itemName: "bread", remaining: 0 }] },
  );

  await setGrant(data, "ayla", "theo", "put", [{ itemName: "cobblestone", count: 2 }], endsAt);
  assert.deepEqual(
    await reserveGrant(data, "ayla", "theo", "take", [{ itemName: "cobblestone", count: 1 }], clock.now()),
    { ok: false, left: [{ itemName: "cobblestone", remaining: 0 }] },
  );
  assert.equal((await reserveGrant(data, "ayla", "theo", "put", [{ itemName: "cobblestone", count: 2 }], clock.now())).ok, true);
});

test("a grant serves only the bot that holds it, its owner and its operation, and owner names do not change case", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;
  await setGrant(data, "ayla", "Theo", "take", [{ itemName: "bread", count: 3 }], endsAt);
  await setGrant(data, "ayla", "theo", "put", [{ itemName: "cobblestone", count: 2 }], endsAt);
  await setGrant(data, "dirk", "theo", "take", [{ itemName: "bread", count: 1 }], endsAt);
  await revokeGrants(data, "dirk", "theo");

  assert.deepEqual(
    await reserveGrant(data, "ayla", "mira", "take", [{ itemName: "bread", count: 1 }], clock.now()),
    { ok: false, left: [{ itemName: "bread", remaining: 0 }] },
  );
  assert.deepEqual(
    (await openGrants(data, "ayla", clock.now())).map((row) => [row.owner, row.operation, row.itemName, row.remaining]),
    [["theo", "put", "cobblestone", 2], ["theo", "take", "bread", 3]],
  );
  assert.equal((await reserveGrant(data, "ayla", "THEO", "take", [{ itemName: "bread", count: 3 }], clock.now())).ok, true);
  await revokeGrants(data, "ayla", "THEO");
  assert.deepEqual(await openGrants(data, "ayla", clock.now()), []);
});

test("a grant or a return of anything but whole items is refused, and nothing is written", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const clock = clockAt();
  const endsAt = clock.now() + MINUTE_MS;
  const [id] = await setGrant(data, "ayla", "theo", "take", [{ itemName: "bread", count: 1 }], endsAt);
  const refused = [
    [],
    [{ itemName: "bread", count: 0 }],
    [{ itemName: "bread", count: 1.5 }],
    [{ itemName: "bread", count: 2 }, { itemName: "bread", count: 1 }],
  ];
  for (const items of refused) {
    await assert.rejects(setGrant(data, "ayla", "theo", "take", items, endsAt), TypeError);
    await assert.rejects(reserveGrant(data, "ayla", "theo", "take", items, clock.now()), TypeError);
  }
  await assert.rejects(returnGrant(data, id, -1), TypeError);
  await assert.rejects(returnGrant(data, id, 1.5), TypeError);
  await returnGrant(data, id, 0);
  assert.deepEqual((await openGrants(data, "ayla", clock.now())).map((row) => [row.grantId, row.remaining]), [[id, 1]]);
});
