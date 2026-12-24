import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fixtureRepo } from "./test-support/fixture-repo.ts";

test("a fixture repository whose files cannot be written leaves no folder behind", () => {
  // "a" is a file, so the file "a/x" has no folder to be written in: the write throws after `git init` has run.
  const prefix = `fixture-repo-${randomUUID()}-`;
  expect(() => fixtureRepo(prefix, { a: "1", "a/x": "2" })).toThrow();
  expect(readdirSync(tmpdir()).filter((name) => name.startsWith(prefix))).toEqual([]);
});
