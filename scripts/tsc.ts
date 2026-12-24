/**
 * `bun scripts/tsc.ts -p <config> --noEmit`: the typecheck behind the `typecheck*` scripts and the build. TypeScript 7
 * (package `typescript7`) by default; `MINE_AI_TSC=6` runs TypeScript 6 (package `typescript`) instead: `check --all`
 * and CI use it, and the build (`dist/` stays as TypeScript 6 emits it). Both packages are read from the one module
 * tree `resolvedModules` finds from the working folder, so one dependency tree is used.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvedModules } from "./modules-guard.ts";

export class TscError extends Error {}

/** The package `MINE_AI_TSC` selects: unset, empty or `7` is TypeScript 7, `6` is TypeScript 6. */
function packageFor(choice: string | undefined): string {
  if (choice === undefined || choice === "" || choice === "7") return "typescript7";
  if (choice === "6") return "typescript";
  throw new TscError(`tsc: MINE_AI_TSC=${choice} is not 6 or 7`);
}

/** The `bin/tsc` of the package `env` selects, in the module tree of `root`. Throws `TscError` when it cannot be used. */
export function tscBin(env: Record<string, string | undefined>, root: string = process.cwd()): string {
  const pkg = packageFor(env.MINE_AI_TSC);
  const modules = resolvedModules(root);
  const bin = modules === null ? undefined : join(modules, pkg, "bin", "tsc");
  if (bin === undefined || !existsSync(bin)) throw new TscError(`tsc: ${pkg} not installed: run bun install --frozen-lockfile`);
  return bin;
}

/** Runs the chosen tsc with `argv`, output inherited; its exit code, or the refusal's 1. */
export function runTsc(argv: readonly string[], env: Record<string, string | undefined>, root: string = process.cwd()): number {
  let bin: string;
  try {
    bin = tscBin(env, root);
  } catch (error) {
    if (!(error instanceof TscError)) throw error;
    console.error(error.message);
    return 1;
  }
  const result = Bun.spawnSync([process.execPath, bin, ...argv], { stdout: "inherit", stderr: "inherit", env: env as Record<string, string> });
  return result.exitCode ?? 1;
}

if (import.meta.main) process.exit(runTsc(process.argv.slice(2), process.env));
