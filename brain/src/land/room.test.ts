// The room text of the work prompt: the room lines of the kinds offered, joined (plan 2026-12-21-land-plots-w2 Task 13).
import assert from "node:assert/strict";
import test from "node:test";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import type { Plot } from "./plots.ts";
import { roomText } from "./room.ts";

const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const EAST: Position = { x: 17, y: 64, z: 0 };

test("the room text joins a farm's and a pen's room lines with a semicolon; an offer with no place says nothing (plan 2026-12-21-land-plots-w2 Task 13)", () => {
  const [home, pen] = new FakeRuntime().seedLand({ home: ORIGIN, pens: [{ x: 0, y: 64, z: 20 }] }) as [Plot, Plot];
  const land = [home, pen];
  const farm = { kind: "farm" as const, land, work: [{ beside: home, side: "east" as const, spot: EAST, work: 0 }] };
  const penOffer = { kind: "pen" as const, land, work: [{ beside: pen, side: "north" as const, unread: true as const }] };
  assert.equal(roomText([farm, penOffer]), "room for a farm: east of your home (flat); room for a pen: north of your pen (unread)");
  assert.equal(roomText([{ ...farm, work: [] }]), undefined, "a farm with no place: no line");
  assert.equal(roomText([]), undefined, "no kind offered: no line");
});
