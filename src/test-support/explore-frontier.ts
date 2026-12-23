// Shared fixtures of the explore_frontier tests: a fake frontier whose reads the test can hold, an explorer bot and navigation stubs.
import { Vec3 } from "vec3";
import { createMovements, type NavigationResult, type NavigationRuntime } from "../navigation/index.js";
import type { ExploreFrontierDependencies } from "../actions/explore-frontier/explore-frontier.js";
import type { FrontierChunk, SessionFrontier } from "../runtime/frontier.js";
import { createFakeBot, type FakeBotOptions } from "./fake-bot/index.js";

export interface TestFrontier extends SessionFrontier {
  record(chunk: FrontierChunk): void;
  setBoundary(boundary: number): void;
  setError(error: string | null): void;
  listenerCount(): number;
  /** Holds the baseline's reply until `release` is called; `asked` settles once the action has asked for the baseline. */
  holdBaseline(): { asked: Promise<void>; release: () => void };
  /** Holds the idle answer (the frontier's writes settled) until `release`; a test that never releases keeps it held. */
  holdIdle(): { release: () => void };
}

export function frontierFixture(initialBoundary = 0): TestFrontier {
  let currentBoundary = initialBoundary;
  let baselineGate: Promise<void> | null = null;
  let baselineAsked = () => {};
  let idleGate: Promise<void> | null = null;
  let error: string | null = null;
  let observedChunks = 1;
  const listeners = new Set<(chunk: FrontierChunk) => void>();
  const close = () => listeners.clear();
  return {
    status: () => ({ observedChunks, pendingChunks: 0, error, countError: null, legacyLeft: 0, legacyImportError: null }),
    started: async () => {},
    whenLegacyImported: async () => {},
    idle: async () => {
      await idleGate;
    },
    boundary: async () => {
      baselineAsked();
      await baselineGate;
      return currentBoundary;
    },
    holdBaseline: () => {
      let release!: () => void;
      baselineGate = new Promise<void>((resolve) => (release = resolve));
      const asked = new Promise<void>((resolve) => (baselineAsked = resolve));
      return { asked, release };
    },
    holdIdle: () => {
      let release!: () => void;
      idleGate = new Promise<void>((resolve) => (release = resolve));
      return { release };
    },
    chunksWithMaterial: () => 0,
    onRecorded: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // This fixture's `record` is immediate, so no chunk is ever seen and still unwritten.
    onPendingRecorded: () => {},
    close,
    [Symbol.dispose]: close,
    record: (chunk) => {
      observedChunks += 1;
      for (const listener of listeners) listener(chunk);
    },
    setBoundary: (next) => {
      currentBoundary = next;
    },
    setError: (next) => {
      error = next;
    },
    listenerCount: () => listeners.size,
  };
}

/**
 * An explorer at the origin's corner (0, 64, 0) in the overworld, on the shared fake bot, awake and holding nothing in
 * use: the action's movement preparation (`session/prepare-body.ts`) lets go of the held item and would wake it.
 */
export function explorerBot(options: Pick<FakeBotOptions, "clock" | "server" | "loadedColumns"> = {}) {
  return createFakeBot({
    ...options,
    position: new Vec3(0, 64, 0),
    overrides: { deactivateItem: () => {}, isSleeping: false, wake: async () => {} },
  });
}

export function completedNavigation(): NavigationResult {
  return { status: "completed", elapsedMs: 1 };
}

export function stoppedNavigation(reason = "No path to the goal"): NavigationResult {
  return { status: "stopped", reason, elapsedMs: 1 };
}

export function testDependencies(navigate: ExploreFrontierDependencies["navigate"]): {
  dependencies: ExploreFrontierDependencies;
  movements: ReturnType<typeof createMovements>;
} {
  const movements = {
    allowDigging: true,
    allowPlacing: true,
    scaffold: { itemType: 1, stateId: 2 },
  } as unknown as ReturnType<typeof createMovements>;
  return {
    movements,
    dependencies: {
      createMovements: (() => movements) as typeof createMovements,
      navigate,
    },
  };
}

export const fakeNavigation = { cancel: () => undefined } as unknown as NavigationRuntime;
