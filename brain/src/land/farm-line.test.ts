// The farm skill line while the bot has no farm: the spec's shorter line, 488 characters, with the send-alone ending; the
// line with a farm kept or a farm plot of its own is 751 characters (702 before plan 2027-01-01-interview-haiku-texts Task 8's clause; 702 from plan 2026-12-27-fix-building-places Task 4).
// Both end with whose a harvest on a member's farm is (57 characters, plan 2026-12-27-collab-live-finds Task 3).
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkInput } from "../mind.ts";
import type { KnownFarm } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import { testPersona, FakeRuntime } from "../testing.ts";
import { workSystemPrompt } from "../llm-mind.ts";
import { offeredLines } from "../prompt-parts.ts";
import { offeredSkillLines } from "../work-skill-lines.ts";

const NO_FARM_LINE = `{"skill":"farm","crop":"<item to plant>"}  make a crop farm like a player on a plot touching your land: leveled, water poured in its middle, tilled and planted with the crop item; needs a hoe, one or more of the crop item (a harvest is planted from its seed: no harvest needed) and a bucket (or a water bucket) carried; send it alone: the step finds the place beside your land, walks there and levels it; a place of your own choice goes in "beside" (home) and "side" (a direction from it); what you reap on another member's farm is that member's`;
const FARM_LINE_LENGTH = 751 + 57;

const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const FARM: Position = { x: -17, y: 64, z: 0 };
const SELF = testPersona().username;

/** A farm the bot keeps a note of, as it was at its last tend. */
const note = (centre: Position): KnownFarm => ({ crop: "wheat_seeds", size: 3, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } });

/**
 * The work input of the test persona. `owner` seeds that player's land as the fake runtime stores it: a home, and the
 * plots in `farmPlots` (none when not given). `farms` is the farm notes the bot keeps; not given means not checked.
 */
async function workInput(options: { readonly farms?: readonly KnownFarm[]; readonly owner?: string; readonly farmPlots?: readonly Position[] } = {}): Promise<WorkInput> {
  const runtime = new FakeRuntime();
  if (options.owner !== undefined) runtime.seedLand({ home: ORIGIN, farms: options.farmPlots ?? [], owner: options.owner });
  return {
    persona: testPersona(),
    objective: { text: "make a farm", requester: "Steve", purpose: null },
    snapshot: runtime.snapshot,
    places: [],
    areas: await runtime.protectedRegions(),
    steps: [],
    paused: [],
    ...(options.farms === undefined ? {} : { farms: options.farms }),
  };
}

const CASES: readonly { readonly name: string; readonly options: Parameters<typeof workInput>[0]; readonly noFarm: boolean }[] = [
  { name: "a home of its own and no farm", options: { farms: [], owner: SELF }, noFarm: true },
  { name: "a farm kept", options: { farms: [note(FARM)], owner: SELF }, noFarm: false },
  { name: "a farm plot of its own with no note", options: { farms: [], owner: SELF, farmPlots: [FARM] }, noFarm: false },
  { name: "another player's farm plot", options: { farms: [], owner: "Steve", farmPlots: [FARM] }, noFarm: true },
  { name: "farms not given (not checked)", options: { owner: SELF }, noFarm: false },
];

for (const { name, options, noFarm } of CASES) {
  test(`the farm line offered and the work prompt, ${name}: ${noFarm ? 488 : 751} characters and whose a member's harvest is`, async () => {
    const input = await workInput(options);
    const line = offeredSkillLines(input).get("farm");
    if (noFarm) assert.equal(line, NO_FARM_LINE);
    else assert.equal(line?.length, FARM_LINE_LENGTH, line ?? "no farm line");
    const prompt = workSystemPrompt(input.persona, false, true, true, false, offeredLines(input));
    assert.ok(prompt.includes(`- ${line}`), prompt);
  });
}
