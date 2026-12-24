// check-reads: scripts/*.ts, package.json
// Limit: only scripts/*.ts and package.json are read. A file under src/ or tests/ that imports the store, or a gate that
// reaches the store through such a file, is not seen. Not widened: declaring those trees would make `check` select this
// guard, and end its audit, on every source edit.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { aliasesFromPackageJson, buildReverseGraph, isTestFile, localSpecifierTarget, runtimeSpecifiers, type ImportAliases } from "./import-graph.ts";

// The verdict store may be imported outside the tests by its users only: the entry, its modules (the unpass and the report module included) and the verdicts script.
const STORE = "scripts/verdict-store.ts";
const ENTRY = "scripts/test-fast-cli.ts";
const DECIDE = "scripts/verdict-decide.ts";
const FINISH = "scripts/verdict-finish.ts";
const UNPASS = "scripts/verdict-unpass.ts";
const REPORT = "scripts/verdict-report.ts";
const STORE_USERS = new Set([ENTRY, DECIDE, FINISH, UNPASS, REPORT, "scripts/verdicts.ts"]);
// The gates and the wide run never reach the store, the entry, its modules or the verdicts script, nor name their files.
const GUARDED = ["scripts/check.ts", "scripts/check-wide.ts"];
const FORBIDDEN = new Set([STORE, ENTRY, DECIDE, FINISH, UNPASS, REPORT, "scripts/verdicts.ts"]);
const FILE_NAMES = ["verdict-store.ts", "test-fast-cli.ts", "verdicts.ts", "verdict-decide.ts", "verdict-finish.ts", "verdict-unpass.ts", "verdict-report.ts"];

interface Pkg {
  readonly scripts?: Record<string, string>;
}
const PKG: Pkg = { scripts: { "test:fast": "bun scripts/test-fast-cli.ts" } };

/** Every production file reachable from `start` by a runtime import, `start` included. */
function closure(start: string, sources: ReadonlyMap<string, string>, aliases: ImportAliases): Set<string> {
  const known = new Set(sources.keys());
  const seen = new Set([start]);
  const queue = [start];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const specifier of runtimeSpecifiers(file, sources.get(file) ?? "")) {
      const target = localSpecifierTarget(file, specifier, known, aliases);
      if (target !== undefined && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return seen;
}

const COMMENT_LINE = /^(\/\/|\*|\/\*)/;
// A run of one of the two scripts by its name: an argv pair `"run", "<name>"` (flags between them allowed), or `bun|npm|pnpm|yarn [run] [-flags] <name>`.
const RUN_BY_NAME = [
  /["']run["']\s*,\s*(?:["']-{1,2}[\w-]+["']\s*,\s*)*["'](test:fast|verdicts)["']/g,
  /\b(?:bun|npm|pnpm|yarn)(?:\s+run)?(?:\s+-{1,2}[\w-]+)*\s+(test:fast|verdicts)(?![\w.:/-])/g,
];

/** The names of the two scripts that `text` runs by name, on its lines that are not comments. */
function runsOf(text: string): string[] {
  const code = text
    .split("\n")
    .filter((line) => !COMMENT_LINE.test(line.trimStart()))
    .join("\n");
  return RUN_BY_NAME.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1]!));
}

/** Every rule of the guard that `sources` (path -> text) and `pkg` break; none when the repository is as the rules say. */
function violations(sources: ReadonlyMap<string, string>, pkg: Pkg): string[] {
  const aliases = aliasesFromPackageJson(pkg);
  const graph = buildReverseGraph(sources, { known: new Set(sources.keys()), aliases });
  const found: string[] = [];
  const productionTypeImporters = (target: string): string[] =>
    [...(graph.typeImporters.get(target) ?? [])].filter((file) => !isTestFile(file)).sort();
  for (const file of productionTypeImporters(STORE)) {
    if (!STORE_USERS.has(file)) found.push(`${file} imports ${STORE}`);
  }
  for (const file of productionTypeImporters(ENTRY)) found.push(`${file} imports ${ENTRY}`);
  // The entry's modules: decide is imported by the entry and finish only, finish by the entry only.
  for (const file of productionTypeImporters(DECIDE)) {
    if (file !== ENTRY && file !== FINISH) found.push(`${file} imports ${DECIDE}`);
  }
  for (const file of productionTypeImporters(FINISH)) {
    if (file !== ENTRY) found.push(`${file} imports ${FINISH}`);
  }
  // The removal of passes and the mark of a file that did not pass: the run's finish and the audit only.
  for (const file of productionTypeImporters(UNPASS)) {
    if (file !== FINISH && file !== "scripts/verdicts.ts") found.push(`${file} imports ${UNPASS}`);
  }
  // The gate report of `verdicts report`: the script only.
  for (const file of productionTypeImporters(REPORT)) {
    if (file !== "scripts/verdicts.ts") found.push(`${file} imports ${REPORT}`);
  }
  for (const start of GUARDED) {
    for (const file of closure(start, sources, aliases)) {
      if (FORBIDDEN.has(file)) found.push(`${start} reaches ${file}`);
      const text = sources.get(file) ?? "";
      for (const name of FILE_NAMES) if (text.includes(name)) found.push(`${file} names ${name}`);
      for (const name of runsOf(text)) found.push(`${file} runs the script ${name}`);
    }
  }
  const scripts = pkg.scripts ?? {};
  const naming = (name: string): string[] => Object.keys(scripts).filter((key) => scripts[key]!.includes(name));
  if (!(scripts["test:fast"] ?? "").includes("test-fast-cli.ts")) found.push("test:fast does not run the entry");
  for (const key of naming("test-fast-cli.ts")) if (key !== "test:fast") found.push(`script ${key} names the entry`);
  for (const key of naming("verdicts.ts")) if (key !== "verdicts") found.push(`script ${key} names verdicts.ts`);
  for (const key of Object.keys(scripts)) {
    if (key === "test:fast" || key === "verdicts") continue;
    for (const name of runsOf(scripts[key]!)) found.push(`script ${key} runs ${name}`);
  }
  return found;
}

const REPO = join(import.meta.dir, "..");
const repoSources = new Map(
  readdirSync(join(REPO, "scripts"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => [`scripts/${name}`, readFileSync(join(REPO, "scripts", name), "utf8")] as const),
);
const repoPkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Pkg;

test("the repository keeps the verdict store to its users, the gates clear of it, and the scripts naming the entry or verdicts.ts as the rules say", () => {
  expect(violations(repoSources, repoPkg)).toEqual([]);
});

test("the guard reads the gates' closure: check.ts reaches import-graph.ts, so the closure is not empty", () => {
  expect(closure("scripts/check.ts", repoSources, aliasesFromPackageJson(repoPkg)).has("scripts/import-graph.ts")).toBe(true);
});

test("a production file importing the store is a violation", () => {
  const sources = new Map([
    [STORE, "export const version = 1;\n"],
    ["scripts/other.ts", `import { version } from "./verdict-store.ts";\nexport const v = version;\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([
    `scripts/other.ts imports ${STORE}`,
  ]);
});

test("another script naming the entry, or test:fast not naming it, is a violation", () => {
  expect(violations(new Map(), { scripts: { "test:fast": "bun scripts/test-fast-cli.ts", "fast-alias": "bun scripts/test-fast-cli.ts" } })).toEqual([
    "script fast-alias names the entry",
  ]);
  expect(violations(new Map(), { scripts: { "test:fast": "bun scripts/test-fast.ts" } })).toEqual(["test:fast does not run the entry"]);
});

// Each row: the code of check.ts and the scripts it runs by name. The bounds of the two patterns each have a row.
const RUN_CASES: [string, string[]][] = [
  [`["bun", "run", "test:fast"]`, ["test:fast"]],
  [`["bun", "run", "verdicts"]`, ["verdicts"]],
  [`["bun", "run", "--silent", "test:fast"]`, ["test:fast"]],
  [`"bun run verdicts"`, ["verdicts"]],
  [`"bun verdicts"`, ["verdicts"]],
  [`"yarn test:fast"`, ["test:fast"]],
  [`"npm run verdicts"`, ["verdicts"]],
  [`"bun run test:fast:ci && bun run verdicts-report"`, []],
];

test.each(RUN_CASES)("check.ts holding %s runs %j by name", (code, names) => {
  const sources = new Map([["scripts/check.ts", `export const x = ${code};\n`]]);
  expect(violations(sources, PKG)).toEqual(names.map((name) => `scripts/check.ts runs the script ${name}`));
});

test("test:fast and verdicts may run each other by name", () => {
  const scripts = {
    "test:fast": "bun scripts/test-fast-cli.ts && bun run verdicts",
    verdicts: "bun scripts/verdicts.ts report && bun run test:fast",
  };
  expect(violations(new Map(), { scripts })).toEqual([]);
});

test("a package script running test:fast or verdicts by name is a violation, with the flags of a run", () => {
  expect(
    violations(new Map(), { scripts: { "test:fast": "bun scripts/test-fast-cli.ts", test: "bun run test:fast", "lint:fast": "pnpm run -s verdicts" } }),
  ).toEqual(["script test runs test:fast", "script lint:fast runs verdicts"]);
});

test("a comment naming a run of test:fast, and a bare label, give nothing", () => {
  const sources = new Map([
    ["scripts/check.ts", `// bun run test:fast is the fast path\n/* yarn verdicts */\nexport const label = "test:fast";\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([]);
});

test("a type import of the entry is a violation", () => {
  const sources = new Map([
    [ENTRY, "export interface Options { retries: number }\n"],
    ["scripts/other.ts", `import type { Options } from "./test-fast-cli.ts";\nexport const o: Options | undefined = undefined;\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([`scripts/other.ts imports ${ENTRY}`]);
});

test("check.ts reaching verdicts.ts through a helper is a violation", () => {
  const sources = new Map([
    ["scripts/check.ts", `import { label } from "./helper.ts";\nexport const x = label;\n`],
    ["scripts/helper.ts", `import { run } from "./verdicts.ts";\nexport const label = run;\n`],
    ["scripts/verdicts.ts", `export const run = 1;\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([
    "scripts/helper.ts names verdicts.ts",
    "scripts/check.ts reaches scripts/verdicts.ts",
  ]);
});

test("the entry's modules: the entry and finish import decide, the entry alone imports finish, and nothing else does", () => {
  const sources = new Map([
    [STORE, "export const version = 1;\n"],
    [DECIDE, `import { version } from "./verdict-store.ts";\nexport const d = version;\n`],
    [FINISH, `import { version } from "./verdict-store.ts";\nimport { d } from "./verdict-decide.ts";\nexport const f = [version, d];\n`],
    [ENTRY, `import { d } from "./verdict-decide.ts";\nimport { f } from "./verdict-finish.ts";\nexport const e = [d, f];\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([]);
});

test.each([
  ["decide", DECIDE],
  ["finish", FINISH],
  ["unpass", UNPASS],
  ["report", REPORT],
])("a production file importing the %s module is a violation", (_name, module) => {
  const sources = new Map([
    [module, "export const m = 1;\n"],
    ["scripts/other.ts", `import { m } from "./${module.replace("scripts/", "")}";\nexport const o = m;\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([`scripts/other.ts imports ${module}`]);
});

test.each([
  ["finish", FINISH],
  ["unpass", UNPASS],
  ["report", REPORT],
])("check.ts reaching the %s module through a helper is a violation", (_name, module) => {
  const short = module.replace("scripts/", "");
  const sources = new Map([
    ["scripts/check.ts", `import { label } from "./helper.ts";\nexport const x = label;\n`],
    ["scripts/helper.ts", `import { run } from "./${short}";\nexport const label = run;\n`],
    [module, `export const run = 1;\n`],
  ]);
  expect(violations(sources, PKG)).toEqual([
    `scripts/helper.ts imports ${module}`,
    `scripts/helper.ts names ${short}`,
    `scripts/check.ts reaches ${module}`,
  ]);
});

test("a package script naming verdicts.ts is a violation", () => {
  expect(
    violations(new Map(), { scripts: { "test:fast": "bun scripts/test-fast-cli.ts", "verdict-dump": "bun scripts/verdicts.ts dump" } }),
  ).toEqual(["script verdict-dump names verdicts.ts"]);
});
