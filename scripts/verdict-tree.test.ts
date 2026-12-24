import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn } from "./test-support/fixture-repo.ts";
import { baseFiles, keyFor, removeRepos, repo, RUNTIME, TEST, testSource, trackFolder, write } from "./test-support/verdict-fixture.ts";
import { inputsOf, keyOf } from "./verdict-key.ts";
import { treeInputs } from "./verdict-tree.ts";

const GITLINK_SHA = "1234567890123456789012345678901234567890";

afterEach(() => removeRepos());

test("a linked project folder is followed", () => {
  const root = repo(baseFiles());
  write(root, "vendor/lib/mod.ts", "export const lib = 1;\n");
  symlinkSync("../vendor/lib", join(root, "src/linked"));
  write(root, TEST, testSource(`import { lib } from "./linked/mod.ts";`));
  const before = keyFor(root);
  write(root, "vendor/lib/mod.ts", "export const lib = 2;\n");
  expect(keyFor(root)).not.toBe(before);
});

test("a gitlink and a deleted tracked file do not throw and are not inputs", () => {
  const root = repo(baseFiles());
  gitIn(root, ["update-index", "--add", "--cacheinfo", `160000,${GITLINK_SHA},src/sub`]);
  mkdirSync(join(root, "src/sub"));
  write(root, "src/gone.ts", "export const g = 1;\n");
  gitIn(root, ["add", "src/gone.ts"]);
  unlinkSync(join(root, "src/gone.ts"));
  const tree = treeInputs(root);
  expect(tree.files.has("src/sub")).toBe(false);
  expect(tree.files.has("src/gone.ts")).toBe(false);
  expect(keyOf(tree, TEST, {}, [], RUNTIME)).not.toBeNull();
});

test("a tree whose git listing fails is an error, never a key", () => {
  const root = mkdtempSync(join(tmpdir(), "verdict-key-"));
  trackFolder(root);
  for (const [path, text] of Object.entries(baseFiles())) write(root, path, text);
  expect(() => treeInputs(root)).toThrow("ls-files");
});

test("a relative import into an existing node_modules file is a package import, not unresolved", () => {
  const files = { ...baseFiles(), ".gitignore": "node_modules\n", "node_modules/pkg/index.ts": "export const pkg = 1;\n" };
  files[TEST] = testSource(`import "../node_modules/pkg/index.ts";\nconst fixture = "./does-not-exist.ts";`);
  const root = repo(files);
  expect(inputsOf(treeInputs(root), TEST).storable).toBe(true);
});
