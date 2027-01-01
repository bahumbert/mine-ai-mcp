import assert from "node:assert/strict";
import test from "node:test";
import type { Navigate, NavigateOptions, NavigationResult } from "../../navigation/index.js";
import { LAVA_TOUCH_DAMAGE } from "../../survival/perception/burn.js";
import { besideLavaOf, recordingLavaSteps } from "./lava-steps.js";

test("a call's lava steps are the sum over its routes, each route counted once though a further leg wraps navigate again", async () => {
  const routes: NavigationResult[] = [
    { status: "stopped", reason: "no path found", elapsedMs: 1, besideLavaSteps: 5 },
    { status: "completed", elapsedMs: 1 },
    { status: "completed", elapsedMs: 1, besideLavaSteps: 3 },
  ];
  const call = new AbortController().signal;
  const navigate: Navigate = async () => routes.shift()!;
  const wrappedTwice = recordingLavaSteps(recordingLavaSteps(navigate, call), call);
  assert.deepEqual(besideLavaOf(call), {}, "nothing walked, nothing named");
  for (let leg = 0; leg < 3; leg += 1) await wrappedTwice({} as NavigateOptions);
  assert.deepEqual(besideLavaOf(call), { besideLava: { steps: 8, damage: LAVA_TOUCH_DAMAGE } });
  assert.deepEqual(besideLavaOf(new AbortController().signal), {}, "another call has its own count");
});
