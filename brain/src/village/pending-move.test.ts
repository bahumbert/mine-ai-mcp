// The move agreed and not ended (`pending-move.ts`) as the goal tier is shown it through the controller.
import assert from "node:assert/strict";
import test from "node:test";
import { friends, proposed, talk } from "./village-fixtures.test.ts";

test("the goal facts: offered to the best friend, pending for each role, hidden while the partner is offline", async () => {
  const { world, ayla, dirk } = friends();
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Dirk" } });
  const { seen } = proposed(world, ayla, dirk);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot()), undefined, "an offer already made to the friend is no longer hinted");
  await dirk.controller.talk.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.deepEqual(dirk.controller.opportunityFacts(dirk.snapshot()), { pending: { partner: "Ayla", role: "mover" } });
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { pending: { partner: "Dirk", role: "host" } });
  assert.equal(dirk.controller.opportunityFacts({ ...dirk.snapshot(), players: [] }), undefined);
});
