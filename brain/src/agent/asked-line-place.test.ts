// An ask between two bots whose line ends with the asker's place: the answer finds it (places of the level 6 trades, answers of the relation score).
import assert from "node:assert/strict";
import test from "node:test";
import type { Persona } from "../persona.ts";
import { TradeBoard } from "../relations/board.ts";
import { withPlaceSaid } from "../relations/places.ts";
import { FakeRuntime } from "../testing.ts";
import { agentFor, clockUntil, onClock, others, say, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import { failedIronObjective, moodyAgent, savedRelations } from "./trade-fixtures.test.ts";

const REFUSING_ROLL = 0.9;
const COPIED = withPlaceSaid("", { x: 900, y: 70, z: -900 });
const PLAIN = "Theo, could you give me 5 bread?";
const ORDER = { spoken_to: ["Ayla"], say: "On it.", route: "act", request: "give Ayla 5 bread", type: "request" };

/** 10 bread and 10 iron ingots carried, `peer` two blocks away, and Steve, a player. */
function near(peer: string): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "bread", count: 10 }, { name: "iron_ingot", count: 10 }], players: [{ username: peer, position: { x: 2, y: 64, z: 0 } }, { username: "Steve", position: { x: 2, y: 64, z: 0 } }] };
  return runtime;
}

/** Ayla on `board`, asked something by `speaker`; her reply asks Theo for bread in a line that holds a place. Resolves with her record of Theo once it holds the ask. */
async function aylaAsks(clock: Parameters<typeof clockUntil>[0], t: Scope, board: TradeBoard, speaker: string) {
  const runtime = near("Theo");
  const ayla = agentFor(t, runtime, { id: "ayla", username: "Ayla" }, talkOptions({ tradeBoard: board, otherAgents: others("Theo") }));
  ayla.chat.reply({ spoken_to: [speaker], say: `${PLAIN}${COPIED}`, route: "talk", request: "", asks_of: ["Theo"], asks_what: "5 bread" });
  await ayla.agent.handle(say(speaker, "Ayla, what do you need?"));
  const recordOfTheo = () => savedRelations(runtime).find((r) => r.partner === "Theo");
  await clockUntil(clock, () => recordOfTheo()?.requests.length === 1);
  return recordOfTheo;
}

const ROWS = [
  { name: "refused", roll: REFUSING_ROLL, asked: 0, ledger: ["request_refused"], agreed: undefined },
  { name: "agreed to", roll: 0, asked: 1, ledger: [], agreed: true },
] as const;
for (const speaker of ["Theo", "Steve"]) {
  for (const row of ROWS) {
    test(`an ask said to ${speaker} whose line holds a place is ${row.name} on the asker's record`, onClock(async (clock, t) => {
      const board = new TradeBoard();
      const recordOfTheo = await aylaAsks(clock, t, board, speaker);
      assert.equal(recordOfTheo()!.requests[0]!.line, PLAIN);
      const persona: Partial<Persona> = { id: "theo", username: "Theo" };
      const theo = moodyAgent(t, near("Ayla"), -8, row.roll, persona, talkOptions({ tradeBoard: board, otherAgents: others("Ayla") }));
      theo.chat.reply(ORDER, ORDER);
      theo.action.reply({ give_up: "test" });
      const release = theo.action.hold();
      // What Theo hears ends with Ayla's place at that moment, not the one her model copied.
      await theo.agent.handle(say("Ayla", withPlaceSaid(PLAIN, { x: 0, y: 64, z: 0 })));
      await clock.advance(2_000);
      const { ledger, requests } = recordOfTheo()!;
      assert.deepEqual([ledger.map((entry) => entry.kind), requests.length, requests[0]?.agreed], [row.ledger, row.asked, row.agreed], theo.logs.join("\n"));
      release();
    }));
  }
}

test("the opening that asks a bot keeps its ask by the line without the place it is said with", onClock(async (clock, t) => {
  const built = await failedIronObjective(t, { otherAgents: others("Theo") }, 30);
  built.planner.reply({ objective: "ask Theo for bread", for: "trading" });
  built.chat.reply({ open: true, to: ["Theo"], topic: "bread", length: "short", say: `${PLAIN}${COPIED}`, asks_of: ["Theo"], asks_what: "5 bread" });
  await clockUntil(clock, () => savedRelations(built.runtime).some((r) => r.partner === "Theo" && r.requests.length === 1));
  assert.deepEqual(built.runtime.said, [`${PLAIN}${withPlaceSaid("", built.runtime.snapshot.position)}`]);
  assert.equal(savedRelations(built.runtime).find((r) => r.partner === "Theo")!.requests[0]!.line, PLAIN);
}));
