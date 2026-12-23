// Tests of the owner compare of build_house: a region's owner is the bot's own whatever the letter case (Minecraft names
// are case-insensitive), so a house of hers under another spelling of her name is her own house, as the runtime's `sameOwner` says.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import type { KnownPlace } from "../mind.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const STANDING = { x: 0.5, y: 64, z: 0.5 };

/** The bot Sana builds one small medieval house and keeps its note and its area; the area's owner is then `owner`. */
async function ownHouseOf(owner: string): Promise<{ place: KnownPlace; area: ProtectedArea }> {
  const places: KnownPlace[] = [];
  const built = new FakeRuntime();
  built.snapshot = { ...built.snapshot, position: STANDING, inventory: SMALL_MEDIEVAL };
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true }, contextFor(built, { style: "medieval", self: "Sana", remember: (next) => places.push(next) }));
  assert.equal(result.status, "done", JSON.stringify(result));
  return { place: places[0]!, area: { ...built.areas[0]!, regionId: 12, owner } };
}

/** The same site asked again where the bot stands, with the region `area` over it and `place` her house note. */
async function askOver(area: ProtectedArea, place: KnownPlace) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: STANDING, inventory: SMALL_MEDIEVAL };
  runtime.areas = [area];
  const result = await runStep({ skill: "build", structure: "house", size: "small", own: true }, contextFor(runtime, { style: "medieval", self: "Sana", ownHouses: () => [place] }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  return result.detail;
}

test("a house of hers under her name in another case is her own: the answer says it is her house", async () => {
  const { place, area } = await ownHouseOf("sana");
  assert.match(await askOver(area, place), /\(yours: the house you built there\)/);
});

test("an unfinished house under her name in another case is resumed as her own, not as one built for the asker", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: STANDING, inventory: SMALL_MEDIEVAL };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const step = { skill: "build", structure: "house", size: "small" } as const;
  runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
  await runStep(step, contextFor(runtime, { style: "medieval", self: "Sana", building }));
  const restarted = { unfinished: { ...building.unfinished!, owner: "sana", part: 0, prepared: false } };
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL };
  const places: KnownPlace[] = [];
  const built = await runStep(step, contextFor(runtime, { style: "medieval", self: "Sana", requester: "Tom", building: restarted, remember: (place) => places.push(place) }));
  assert.equal(built.status, "done", JSON.stringify(built));
  assert.equal(places.at(-1)!.name, "the small medieval house you built");
});
