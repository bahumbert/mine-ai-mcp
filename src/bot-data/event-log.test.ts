import assert from "node:assert/strict";
import test from "node:test";
import { botEventInputSchema, botEventSchema } from "./event-log.js";

test("cave transitions accept the same position and dimension when written and read", () => {
  for (const type of ["cave_entered", "cave_left"]) {
    const event = { type, observedAt: "2026-11-27T10:00:00Z", summary: "Cave transition",
      payload: { position: { x: 12, y: -4, z: 3 }, dimension: "overworld" } };
    const stored = { ...event, eventId: 1, botId: "a" };
    for (const [field, valid, invalid] of [
      ["observedAt", { ...event, observedAt: "a" }, { ...event, observedAt: "" }],
      ["summary", { ...event, summary: "a" }, { ...event, summary: "" }],
      ["dimension", { ...event, payload: { ...event.payload, dimension: "a" } },
        { ...event, payload: { ...event.payload, dimension: "" } }],
    ] as const) {
      assert.equal(botEventInputSchema.safeParse(valid).success, true, field);
      assert.equal(botEventInputSchema.safeParse(invalid).success, false, field);
      assert.equal(botEventSchema.safeParse({ ...valid, eventId: 1, botId: "a" }).success, true, field);
      assert.equal(botEventSchema.safeParse({ ...invalid, eventId: 1, botId: "a" }).success, false, field);
    }
    assert.equal(botEventSchema.safeParse(stored).success, true);
    assert.equal(botEventSchema.safeParse({ ...stored, eventId: 0 }).success, false);
    assert.equal(botEventSchema.safeParse({ ...stored, botId: "" }).success, false);
    assert.equal(botEventInputSchema.safeParse({ ...event, payload: { position: event.payload.position } }).success, false);
  }
});
