// What the request hold does with a "lend" or "help" yes on a turned-down roll (plan 2026-12-26-collab-share-and-lend Task 4).
import assert from "node:assert/strict";
import test from "node:test";
import { RequestHold, SendBack } from "./chat-reply-checks.ts";
import type { ChatInput } from "./mind.ts";
import { refuseAsks } from "./relations/order-refusal.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

/** Steve's line, with his roll turned down. */
const input = (): ChatInput => ({
  persona: testPersona(),
  message: { username: "Steve", channel: "chat", message: "Ayla, help me out?", addressed: true },
  history: [], snapshot: new FakeRuntime().snapshot, activity: "idle", places: [], areas: [],
  relations: { block: "", tradeOn: true, refuses: true },
});

test("a \"lend\": \"yes\" to give an asker its own goods back is not the roll's to turn down", () => {
  const back: ChatInput = { ...input(), chest: { asked: { list: [{ item: "cobblestone", count: 3 }], held: [], back: true } } };
  assert.equal(new RequestHold(back).checkAsk({ lend: "yes" }), false);
  assert.throws(() => new RequestHold(back).checkAsk({ lend: "yes", help: "yes" }), (error: unknown) => error instanceof SendBack && !error.message.includes(`"lend"`));
  assert.deepEqual(refuseAsks({ say: "Here.", route: "talk", request: "", lend: "yes", help: "yes" }, true), { say: "", route: "talk", request: "", lend: "yes", help: "no", refusedByCode: { help: true } });
});

test("a \"yes\" goes back once with the reason's id, then the hold answers true for the same line", () => {
  const hold = new RequestHold(input());
  assert.throws(() => hold.checkAsk({ help: "yes" }), (error: unknown) => error instanceof SendBack && error.reason === "ask-turned-down");
  assert.equal(hold.checkAsk({ help: "yes" }), true);
  assert.equal(hold.checkAsk({ lend: "yes" }), true, "the one send-back covers both fields");
});
