import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdtempSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { baseFiles, DECLARED_FILES, MARK, removeRepos, repo, TEST, testSource, TRACE_FILES, trackFolder, write } from "./test-support/verdict-fixture.ts";
import { auditId, changedIn, covered, linkedModule } from "./verdict-audit-id.ts";
import { inputsOf } from "./verdict-key.ts";
import { treeInputs } from "./verdict-tree.ts";

afterEach(() => removeRepos());

test("covered lists the opened paths outside the test's inputs", () => {
  const root = repo(baseFiles());
  expect(covered(treeInputs(root), TEST, ["src/mod.ts", "docs/notes.md"])).toEqual(["docs/notes.md"]);
});

/** The audit id of a test of a fixture, under an environment. */
function auditFor(root: string, env: Record<string, string | undefined> = {}, test = TEST): string {
  return auditId(treeInputs(root), test, env);
}

test.each([
  `import { readFileSync } from "node:fs";`,
  `import { readFile } from "node:fs/promises";`,
  `Bun.spawnSync(["true"]);`,
  `import { Database } from "bun:sqlite";`,
  `import { DatabaseSync } from "node:sqlite";`,
  `const { file } = Bun;`,
  `const { write }: typeof Bun = Bun;`,
  `const { file } = await import("bun");`,
  `const bun = require("bun");`,
  `await import([".", "types.ts"].join("/"));`,
  "await import(`./${\"types\"}.ts`);",
  `await import("./" + "types.ts");`,
])("a module using %s is audited", (use) => {
  const root = repo(baseFiles());
  write(root, "src/deep.ts", `${use}\nexport const deep = 1;\n`);
  const before = auditFor(root);
  write(root, "src/deep.ts", `${use}\nexport const deep = 2;\n`);
  expect(auditFor(root)).not.toBe(before);
});

test.each([
  `const { A_VAR } = Bun.env;`,
  `await import("./types.ts");`,
  `const here = import.meta.dir;`,
  `import type { Database } from "bun:sqlite";`,
  `await import(\`./types.ts\`);`,
  `await import("./types.ts", { with: { type: "ts" } });`,
  `const { A_VAR } = Bun?.env;`,
])("a module using %s is not audited", (use) => {
  const root = repo(baseFiles());
  write(root, "src/deep.ts", `${use}\nexport const deep = 1;\n`);
  const before = auditFor(root);
  write(root, "src/deep.ts", `${use}\nexport const deep = 2;\n`);
  expect(auditFor(root)).toBe(before);
});

test("the audit id changes with the value of a variable the closure reads", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const flag = process.env.X_FLAG;`));
  expect(auditFor(root, {})).not.toBe(auditFor(root, { X_FLAG: "1" }));
  expect(auditFor(root, { X_FLAG: "1" })).not.toBe(auditFor(root, { X_FLAG: "2" }));
});

/** A fixture and the change made to the checkout after it: each one must move the audit id. */
type AuditChange = [string, Record<string, string>, (root: string) => void];
const SETTING_CHANGES: Array<[string, string]> = [
  ["package.json", `{"name":"changed"}\n`],
  ["bunfig.toml", "[test]\nchanged = 1\n"],
  ["tsconfig.json", '{ "changed": true }\n'],
  [".env.test", "A=2\n"],
];
const AUDIT_CHANGES: AuditChange[] = [
  ["a declared data file edited", DECLARED_FILES, (root) => write(root, "data/a.yaml", "a: 2\n")],
  ["a matching declared data file added", DECLARED_FILES, (root) => write(root, "data/b.yaml", "b: 1\n")],
  ["a declared data file made executable", DECLARED_FILES, (root) => chmodSync(join(root, "data/a.yaml"), 0o755)],
  [
    "an imported JSON file edited",
    { ...baseFiles(), "src/opt.json": `{"a":1}\n`, [TEST]: testSource(`import opt from "./opt.json";`) },
    (root) => write(root, "src/opt.json", `{"a":2}\n`),
  ],
  [
    "a path the test names appearing",
    { ...baseFiles(), [TEST]: testSource(`const sample = "data/new.json";`) },
    (root) => write(root, "data/new.json", "{}\n"),
  ],
  ...SETTING_CHANGES.map(([file, text]): AuditChange => [`the setting file ${file} edited`, baseFiles(), (root) => write(root, file, text)]),
  ...Object.keys(TRACE_FILES).map(
    (file): AuditChange => [`the trace module ${file} edited`, { ...baseFiles(), ...TRACE_FILES }, (root) => write(root, file, "export const changed = 2;\n")],
  ),
];

test.each(AUDIT_CHANGES)("the audit id changes with %s", (_name, files, change) => {
  const root = repo(files);
  const before = auditFor(root);
  change(root);
  expect(auditFor(root)).not.toBe(before);
});

test("the audit id holds with an unread variable, an unrelated file and a plain imported module", () => {
  const root = repo(baseFiles());
  const before = auditFor(root, { UNREAD_VAR: "1" });
  write(root, "docs/notes.md", "changed\n");
  write(root, "src/unrelated.ts", "export const unrelated = 2;\n");
  write(root, "src/deep.ts", "export const deep = 3;\n");
  expect(auditFor(root, { UNREAD_VAR: "2" })).toBe(before);
});

/** A copy of a repository's folder as a run makes it: the files, no `.git`. */
function copyOf(root: string): string {
  const parent = mkdtempSync(join(tmpdir(), "verdict-copy-"));
  trackFolder(parent);
  const copy = join(parent, "tree");
  cpSync(root, copy, { recursive: true, filter: (source) => basename(source) !== ".git" });
  return copy;
}

test("changedIn holds for a copy as made, and after an unrelated edit or file in the copy", () => {
  const root = repo(baseFiles());
  const tree = treeInputs(root);
  const copy = copyOf(root);
  expect(changedIn(tree, copy)(TEST)).toBe(false);
  write(copy, "src/unrelated.ts", "export const unrelated = 3;\n");
  write(copy, "src/extra.ts", "export const extra = 1;\n");
  expect(changedIn(tree, copy)(TEST)).toBe(false);
});

/**
 * A fixture, then a change made after its tree was read and its copy taken: `root` is the checkout, `copy` the copy.
 * Each change must make `changedIn` true.
 */
const CHANGED_IN: Array<[string, Record<string, string>, (root: string, copy: string) => void]> = [
  ["the test edited in the copy", baseFiles(), (_root, copy) => write(copy, TEST, testSource(`const extra = 1;`))],
  ["a plain imported module edited in the copy", baseFiles(), (_root, copy) => write(copy, "src/deep.ts", "export const deep = 2;\n")],
  ["a declared data file edited in the copy", DECLARED_FILES, (_root, copy) => write(copy, "data/a.yaml", "a: 2\n")],
  ["a declared data file deleted from the copy", DECLARED_FILES, (_root, copy) => unlinkSync(join(copy, "data/a.yaml"))],
  ["a declared data file made executable in the copy only", DECLARED_FILES, (_root, copy) => chmodSync(join(copy, "data/a.yaml"), 0o755)],
  [
    "a path the test names appearing in the copy only",
    { ...baseFiles(), [TEST]: testSource(`const sample = "data/new.json";`) },
    (_root, copy) => write(copy, "data/new.json", "{}\n"),
  ],
  ...Object.keys(TRACE_FILES).map(
    (file): [string, Record<string, string>, (root: string, copy: string) => void] => [
      `the trace module ${file} edited in the copy`,
      { ...baseFiles(), ...TRACE_FILES },
      (_root, copy) => write(copy, file, "export const changed = 2;\n"),
    ],
  ),
  ["a glob match added to the checkout only", DECLARED_FILES, (root) => write(root, "data/b.yaml", "b: 1\n")],
  [
    "x.ts added to the checkout beside the imported x/index.ts",
    { ...baseFiles(), "src/x/index.ts": "export const x = 'index';\n", [TEST]: testSource(`import { x } from "./x";`) },
    (root) => write(root, "src/x.ts", "export const x = 'file';\n"),
  ],
  ...[".env.local", "scripts/reads-watch.ts"].map(
    (file): [string, Record<string, string>, (root: string, copy: string) => void] => [
      `${file} added to the checkout only`,
      baseFiles(),
      (root) => write(root, file, "export const added = 1;\n"),
    ],
  ),
];

test.each(CHANGED_IN)("changedIn is true after %s", (_name, files, change) => {
  const root = repo(files);
  const tree = treeInputs(root);
  const copy = copyOf(root);
  change(root, copy);
  expect(changedIn(tree, copy)(TEST)).toBe(true);
});

test("changedIn is false for a copy of a checkout whose declared file was made executable before the tree was read", () => {
  const root = repo(DECLARED_FILES);
  chmodSync(join(root, "data/a.yaml"), 0o755);
  const tree = treeInputs(root);
  const copy = copyOf(root);
  expect(changedIn(tree, copy)(TEST)).toBe(false);
});

test("changedIn is false when a path under '.tmp' the test names is in the checkout and not in the copy", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const sample = ".tmp/x.json";`));
  const tree = treeInputs(root);
  const copy = copyOf(root);
  write(root, ".tmp/x.json", "{}\n");
  expect(changedIn(tree, copy)(TEST)).toBe(false);
});

test("changedIn reads a copy's existence again on each call", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const sample = "data/new.json";`));
  const tree = treeInputs(root);
  const copy = copyOf(root);
  expect(changedIn(tree, copy)(TEST)).toBe(false);
  write(copy, "data/new.json", "{}\n");
  expect(changedIn(tree, copy)(TEST)).toBe(true);
});

test("a closure module reached through a link is named by its path in the project", () => {
  const root = repo(baseFiles());
  write(root, "vendor/lib/mod.ts", "export const lib = 1;\n");
  symlinkSync("../vendor/lib", join(root, "src/linked"));
  write(root, TEST, testSource(`import { lib } from "./linked/mod.ts";`));
  expect(linkedModule(treeInputs(root), TEST)).toBe("src/linked/mod.ts");
});

test("a test file behind a link is named by its own path", () => {
  const root = repo(baseFiles());
  write(root, "vendor/lib/feature.test.ts", testSource());
  symlinkSync("../vendor/lib", join(root, "src/linked"));
  expect(linkedModule(treeInputs(root), "src/linked/feature.test.ts")).toBe("src/linked/feature.test.ts");
});

test("a declared data file behind a link is not a closure module: no linked module", () => {
  const root = repo(baseFiles());
  write(root, "vendor/data/opt.json", "{}\n");
  symlinkSync("../vendor/data", join(root, "src/data"));
  write(root, TEST, testSource(`// ${MARK}: src/data/*.json`));
  const tree = treeInputs(root);
  expect(inputsOf(tree, TEST).files).toContain("src/data/opt.json");
  expect(linkedModule(tree, TEST)).toBeNull();
});
