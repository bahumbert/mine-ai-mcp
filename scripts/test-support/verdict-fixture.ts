import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { keyOf } from "../verdict-key.ts";
import { treeInputs } from "../verdict-tree.ts";
import { fixtureRepo, gitIn } from "./fixture-repo.ts";

// Built apart, so no line of this file opens a comment with the marker word (data-readers reads those lines).
export const MARK = ["check", "reads"].join("-");
export const TEST = "src/feature.test.ts";
export const RUNTIME = "1.3.0";

const roots: string[] = [];

/** Removes every folder the tests made (repositories, nested repositories, copies). */
export function removeRepos(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** Adds a folder a test made, so `removeRepos` removes it. */
export function trackFolder(path: string): void {
  roots.push(path);
}

export function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

export function testSource(extra = ""): string {
  return [
    `import { expect, test } from "bun:test";`,
    `import { value } from "./mod.ts";`,
    `import type { Shape } from "./types.ts";`,
    extra,
    `const shape: Shape = { a: value };`,
    `test("feature", () => { expect(shape.a).toBe(1); });`,
    ``,
  ].join("\n");
}

export function baseFiles(): Record<string, string> {
  return {
    [TEST]: testSource(),
    "src/mod.ts": `import { deep } from "./deep.ts";\n\nexport const value: number = deep;\n`,
    "src/deep.ts": `export const deep = 1;\n`,
    "src/types.ts": `export type Shape = { a: number };\n`,
    "src/unrelated.ts": `export const unrelated = 1;\n`,
    "scripts/tsconfig.json": "{}\n",
    "docs/notes.md": "notes\n",
    "bun.lock": "lock\n",
    "package.json": `{"name":"fixture"}\n`,
    "tsconfig.json": "{}\n",
    ".env.test": "A=1\n",
    ".env": "B=1\n",
    "patches/x.patch": "patch\n",
    "bunfig.toml": "[test]\n",
  };
}

export const TRACE_FILES = {
  "scripts/reads-audit.ts": "export const audit = 1;\n",
  "scripts/reads-watch.ts": "export const watch = 1;\n",
  "scripts/verdicts.ts": `import { store } from "./verdict-store.ts";\nexport const verdicts = store;\n`,
  "scripts/verdict-store.ts": "export const store = 1;\n",
};

/** A fixture that reads data/*.yaml through a declaration, with a data file and the test reading the module. */
export const DECLARED_FILES: Record<string, string> = {
  ...baseFiles(),
  "src/reader.ts": `// ${MARK}: data/*.yaml\nexport const rows = 1;\n`,
  "data/a.yaml": "a: 1\n",
  [TEST]: testSource(`import "./reader.ts";`),
};

export function repo(files: Record<string, string>): string {
  const root = fixtureRepo("verdict-key-", files);
  trackFolder(root);
  return root;
}

/** A repository at `<temporary folder>/a/root`: `../../` from its root is still that folder, so a file there is outside it. */
export function nestedRepo(files: Record<string, string>): { root: string; parent: string } {
  const parent = mkdtempSync(join(tmpdir(), "verdict-key-"));
  trackFolder(parent);
  const root = join(parent, "a", "root");
  mkdirSync(root, { recursive: true });
  return { root: initRepo(root, files), parent };
}

export function initRepo(root: string, files: Record<string, string>): string {
  gitIn(root, ["init", "-q"]);
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  return root;
}

export function keyFor(root: string, env: Record<string, string | undefined> = {}, folders: string[] = [], runtime = RUNTIME, test = TEST): string {
  const result = keyOf(treeInputs(root), test, env, folders, runtime);
  if (result === null) throw new Error(`no key for ${test}`);
  return result.key;
}
