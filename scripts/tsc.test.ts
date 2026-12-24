import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tscBin, TscError } from "./tsc.ts";

const REPO = join(import.meta.dir, "..");
const WRAPPER = join(import.meta.dir, "tsc.ts");

/** Runs the wrapper with `args` and `MINE_AI_TSC` set to `value` (`undefined` unsets it). */
function wrapper(args: string[], value: string | undefined) {
  const env: Record<string, string | undefined> = { ...process.env };
  if (value === undefined) delete env.MINE_AI_TSC;
  else env.MINE_AI_TSC = value;
  return Bun.spawnSync([process.execPath, WRAPPER, ...args], { cwd: REPO, env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" });
}

test("tscBin: unset, empty and 7 give TypeScript 7; 6 gives TypeScript 6", () => {
  for (const value of [undefined, "", "7"]) {
    expect(tscBin({ MINE_AI_TSC: value }, REPO)).toBe(join(REPO, "node_modules", "typescript7", "bin", "tsc"));
  }
  expect(tscBin({ MINE_AI_TSC: "6" }, REPO)).toBe(join(REPO, "node_modules", "typescript", "bin", "tsc"));
});

test("tscBin: any other MINE_AI_TSC value is refused by name", () => {
  expect(() => tscBin({ MINE_AI_TSC: "8" }, REPO)).toThrow(TscError);
  expect(() => tscBin({ MINE_AI_TSC: "8" }, REPO)).toThrow("MINE_AI_TSC=8 is not 6 or 7");
});

test("tscBin: a missing package stops with the install message", () => {
  const root = mkdtempSync(join(tmpdir(), "tsc-missing-"));
  try {
    expect(() => tscBin({}, root)).toThrow("tsc: typescript7 not installed: run bun install --frozen-lockfile");
    expect(() => tscBin({ MINE_AI_TSC: "6" }, root)).toThrow("tsc: typescript not installed: run bun install --frozen-lockfile");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the wrapper runs the package MINE_AI_TSC selects: its version shows which compiler ran", () => {
  expect(wrapper(["--version"], undefined).stdout.toString()).toContain("Version 7.0.2");
  expect(wrapper(["--version"], "7").stdout.toString()).toContain("Version 7.0.2");
  expect(wrapper(["--version"], "6").stdout.toString()).toContain("Version 6.0.3");
  const refused = wrapper(["--version"], "8");
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain("MINE_AI_TSC=8 is not 6 or 7");
});

test("the wrapper reports a type error the same way under TypeScript 6 and 7, and passes a clean project under both", () => {
  const root = mkdtempSync(join(tmpdir(), "tsc-fixture-"));
  try {
    const bad = join(root, "bad");
    const clean = join(root, "clean");
    for (const [dir, source] of [
      [bad, 'const count: number = "one";\nexport { count };\n'],
      [clean, "export const count: number = 1;\n"],
    ] as const) {
      mkdirSync(dir);
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ["a.ts"] }));
      writeFileSync(join(dir, "a.ts"), source);
    }
    for (const value of ["6", "7"]) {
      const result = wrapper(["-p", join(bad, "tsconfig.json"), "--noEmit"], value);
      const output = result.stdout.toString() + result.stderr.toString();
      expect(result.exitCode).not.toBe(0);
      expect(output).toContain("a.ts(1,7): error TS2322");
      expect(wrapper(["-p", join(clean, "tsconfig.json"), "--noEmit"], value).exitCode).toBe(0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// check-reads: tsconfig*.json, */tsconfig*.json, package.json
// No check keeps build info (facts `test-speed-and-load.md`): each typecheck config is read resolved (`--showConfig`, its
// `extends` chains included), and none sets `incremental`, `composite` or `tsBuildInfoFile`. A mutant that sets
// `incremental` in one of them turns this red.
test("no typecheck config keeps build info: no incremental, composite or build info file in any typecheck's config", () => {
  const scripts = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).scripts as Record<string, string>;
  // A config a script names that the tree does not have is skipped (`monitor/` is not in every checkout).
  const configs = Object.entries(scripts)
    .filter(([name]) => name.startsWith("typecheck"))
    .map(([, command]) => command.match(/-p (\S+)/u)?.[1])
    .filter((config): config is string => config !== undefined && existsSync(join(REPO, config)));
  expect(configs.length).toBeGreaterThan(0);
  for (const config of configs) {
    const shown = wrapper(["-p", config, "--showConfig"], "6");
    expect(shown.exitCode).toBe(0);
    const options = JSON.parse(shown.stdout.toString()).compilerOptions as Record<string, unknown>;
    for (const key of ["incremental", "composite", "tsBuildInfoFile"]) {
      expect({ config, key, set: Boolean(options[key]) }).toEqual({ config, key, set: false });
    }
  }
});

test("package.json: each typecheck script and the build run through the wrapper", () => {
  const scripts = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).scripts as Record<string, string>;
  expect(scripts.typecheck).toBe("bun scripts/tsc.ts -p tsconfig.check.json --noEmit");
  expect(scripts["typecheck:scenarios"]).toBe("bun scripts/tsc.ts -p scenarios/tsconfig.json --noEmit");
  expect(scripts["typecheck:tests"]).toBe("bun scripts/tsc.ts -p tests/tsconfig.json --noEmit");
  expect(scripts["typecheck:brain"]).toBe("bun scripts/tsc.ts -p brain/tsconfig.json --noEmit");
  expect(scripts["typecheck:launcher"]).toBe("bun scripts/tsc.ts -p launcher/tsconfig.json --noEmit");
  expect(scripts["typecheck:monitor"]).toBe("bun scripts/tsc.ts -p monitor/tsconfig.json --noEmit");
  expect(scripts["typecheck:scripts"]).toBe("bun scripts/tsc.ts -p scripts/tsconfig.json --noEmit");
  expect(scripts.build).toContain("MINE_AI_TSC=6 bun scripts/tsc.ts -p tsconfig.build.json");
});
