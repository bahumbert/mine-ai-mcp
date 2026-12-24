import assert from "node:assert/strict";
import test from "node:test";
import { EVENT_PAGE, readEventPages } from "./runtime-events.ts";

const said = (username: string, message: string, direction = "incoming") => ({ type: "player_message", payload: { username, channel: "chat", direction, message, addressed: false } });
const page = (events: readonly unknown[], remainingEventCount: number) => ({ result: { events, remainingEventCount } });

test("readEventPages reads every page until none remains, asking for the largest page each time", async () => {
  const pages = [page([said("Theo", "one"), { type: "hurt_by", payload: { attacker: "Zed", direct: null, at: 5 } }], 1), page([said("Theo", "two")], 0)];
  const limits: number[] = [];
  const events = await readEventPages(async (limit) => {
    limits.push(limit);
    return pages.shift();
  });
  assert.deepEqual(limits, [EVENT_PAGE, EVENT_PAGE]);
  assert.deepEqual(events.messages.map((m) => m.message), ["one", "two"]);
  assert.deepEqual(events.hurts, [{ attacker: "Zed", direct: null, at: 5 }]);
});

test("readEventPages keeps a hurt's damage kind and the hostiles beside the bot, and reads an older hurt without them", async () => {
  const withKind = { type: "hurt_by", payload: { attacker: "Zed", direct: null, kind: "player_attack", near: ["creeper", "zombie"], at: 6 } };
  const events = await readEventPages(async () => page([withKind, { type: "hurt_by", payload: { attacker: "Zed", direct: "arrow", at: 7 } }], 0));
  assert.deepEqual(events.hurts, [
    { attacker: "Zed", direct: null, kind: "player_attack", near: ["creeper", "zombie"], at: 6 },
    { attacker: "Zed", direct: "arrow", at: 7 },
  ]);
});

test("readEventPages keeps the health a hit took, 0 included", async () => {
  const hurt = (lost: number) => ({ type: "hurt_by", payload: { attacker: "Zed", direct: null, lost, at: 8 } });
  const events = await readEventPages(async () => page([hurt(6.5), hurt(0)], 0));
  assert.deepEqual(events.hurts, [{ attacker: "Zed", direct: null, lost: 6.5, at: 8 }, { attacker: "Zed", direct: null, lost: 0, at: 8 }]);
});

const SEEN = "2026-12-23T10:00:00.000Z";
const seen = (type: string, payload: unknown, observedAt = SEEN) => ({ type, payload, observedAt });
const fightEnd = (target: string, outcome: string, hitsLanded: number) => ({ target, outcome, met: null, hitsLanded, hitsTaken: 1, swings: 3, marked: true });

test("readEventPages keeps the hits, deaths and fight ends in the order read, across pages, at the time each was recorded", async () => {
  const hurt = { attacker: "Zed", direct: null, lost: 3, at: 8 };
  const pages = [
    page([seen("hurt_by", hurt), seen("player_death", { dimension: "overworld", cause: "Zed did it" })], 1),
    page([seen("fight_ended", fightEnd("Zed", "bot_died", 2), "2026-12-23T10:00:01.000Z"), seen("hurt_by", { ...hurt, at: 9 })], 0),
  ];
  const events = await readEventPages(async () => pages.shift());
  assert.deepEqual(events.combat, [
    { kind: "hurt", hurt },
    { kind: "death", at: Date.parse(SEEN) },
    { kind: "fight", target: "Zed", outcome: "bot_died", hitsLanded: 2, at: Date.parse(SEEN) + 1_000 },
    { kind: "hurt", hurt: { ...hurt, at: 9 } },
  ]);
  assert.deepEqual(events.hurts, [hurt, { ...hurt, at: 9 }]);
});

test("readEventPages drops the bot's own lines and events it does not read", async () => {
  const events = await readEventPages(async () => page([said("Ayla", "my own line", "outgoing"), { type: "block_broken", payload: {} }, said("Theo", "hi")], 0));
  assert.deepEqual(events.messages.map((m) => m.message), ["hi"]);
});

test("readEventPages keeps the distance a localized-chat server reports, and only that", async () => {
  const withDistance = { type: "player_message", payload: { username: "Theo", channel: "whisper", direction: "incoming", message: "psst", addressed: true, distance: 7 } };
  const events = await readEventPages(async () => page([withDistance, said("Vex", "far")], 0));
  assert.deepEqual(events.messages, [
    { username: "Theo", channel: "whisper", message: "psst", addressed: true, distance: 7 },
    { username: "Vex", channel: "chat", message: "far", addressed: false },
  ]);
});

test("readEventPages fails on a reply that is not the events shape, so the poll logs it and tries again", async () => {
  await assert.rejects(readEventPages(async () => ({ result: "nope" })));
});
