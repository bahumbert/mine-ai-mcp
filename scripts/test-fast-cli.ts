/**
 * `bun run test:fast`'s entry: `test-fast.ts` with the verdict store around its run (spec `2026-12-22-test-verdict-store`).
 * `shadow` (the default): every file runs, and the run records which files the store would have skipped. `skip` (set
 * on the master's go, behind the gate): only the files the store cannot serve run. `off` (`--no-store`, `CI` set,
 * arguments after `--`, a store path that is a file, installed modules not matching the lock): every file runs and
 * nothing is stored. A store folder that cannot be written serves nothing: every file runs, its reds are still tried, and
 * no pass or record is written (`unwritableReason`). The store is imported by this entry, its two modules
 * `verdict-decide.ts` and `verdict-finish.ts`, `verdict-unpass.ts` (the removal of passes, shared with `verdicts.ts`),
 * `verdict-report.ts` (the gate report, read by `verdicts.ts` only), and `verdicts.ts`; `check --wide` takes `test-fast.ts`
 * with no hook.
 */
import { existsSync, statSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { checkModules } from "./modules-guard.ts";
import { main, type RunHooks } from "./test-fast.ts";
import { probeWrite, startRun, type Run, type StoreMode, type VerdictOptions } from "./verdict-decide.ts";
import { finishRun, PREFIX } from "./verdict-finish.ts";
import { storeDir } from "./verdict-store.ts";

/** The mode of the live entry. `skip` waits for the master's go after the gate (`verdicts report`). */
export const STORE_MODE: StoreMode = "shadow";

/**
 * The hooks of `test:fast` (`RunHooks`): `before` decides each file and names the files to run, `after` checks the
 * shards and stores what they showed. A store that cannot run (an error, or an off reason) runs every file and says so.
 * A store that cannot be written serves nothing and still tries the reds: nothing is served, every file runs, no pass and
 * no record is written, and the line names the refused write (`finishRun`, `unservedLine`).
 */
export function verdictHooks(options: VerdictOptions): RunHooks {
  let current: Run | null = null;
  let offLine = "";
  return {
    before(files, passThrough, noStore) {
      current = null;
      offLine = "";
      try {
        const reason = offReason(options, passThrough, noStore);
        if (reason !== null) {
          offLine = offText(reason);
          return { run: files };
        }
        const run = startRun(options, files, unwritableReason(options));
        current = run;
        return { run: run.decisions.filter((decision) => run.mode === "shadow" || !decision.wouldSkip).map((decision) => decision.file) };
      } catch (error) {
        offLine = offText(messageOf(error));
        return { run: files };
      }
    },
    after(shards) {
      const run = current;
      current = null;
      if (run === null) return { lines: offLine === "" ? [] : [offLine] };
      try {
        return { lines: [finishRun(options, run, shards)] };
      } catch (error) {
        return { lines: [failedAfterText(run, messageOf(error))] };
      }
    },
  };
}

function offText(reason: string): string {
  return `${PREFIX} off (${reason})`;
}

/** The line for a store that failed after its shards ran: in skip mode the files it had skipped did not run, so the line says so. */
function failedAfterText(run: Run, message: string): string {
  if (run.mode === "shadow") return offText(message);
  const skips = run.decisions.filter((decision) => decision.wouldSkip).length;
  return `${offText(message)}, skipped ${skips} of ${run.decisions.length} files from the store`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why the store does not run this time, or null when it runs. */
function offReason(options: VerdictOptions, passThrough: readonly string[], noStore: boolean): string | null {
  if (noStore) return "--no-store";
  if (options.env.CI) return "CI set";
  if (passThrough.length > 0) return "arguments after --";
  if (existsSync(options.dir) && !statSync(options.dir).isDirectory()) return "store path is not a folder";
  const modules = (options.modules ?? checkModules)(options.root);
  if (!modules.ok) return "node_modules do not match the lock";
  return null;
}

/**
 * Why a store folder that refuses a probe write serves nothing, or null when it takes one. Such a run keeps its run, so its
 * reds are still tried: nothing is served, every file runs, and no pass or record is written. A full disk or an exceeded
 * quota is not that: those fail one entry at a time, where the run says so (`store failed`).
 */
function unwritableReason(options: VerdictOptions): string | null {
  try {
    (options.probe ?? probeWrite)(options.dir);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOSPC" || code === "EDQUOT" ? null : `store cannot be written: ${code ?? messageOf(error)} ${options.dir}`;
  }
}

/** The live entry: `test:fast` with the store in `STORE_MODE`, its folder from the environment. */
export async function runTestFast(argv: readonly string[]): Promise<number> {
  const root = join(import.meta.dir, "..");
  const hooks = verdictHooks({
    root,
    env: process.env,
    mode: STORE_MODE,
    dir: storeDir(process.env, os.homedir()),
    now: () => new Date().getTime(),
    load: () => os.loadavg()[0],
    cores: os.availableParallelism(),
  });
  return main(argv, hooks, import.meta.path);
}

if (import.meta.main) process.exit(await runTestFast(process.argv.slice(2)));
