import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The call budget (`.agent/knowledge/facts/call-budget.md`, one row per call source) is kept true by this test: it
// reads the sources as text, no model. A new call source needs its row before it merges; a row needs its source.

const here = fileURLToPath(new URL(".", import.meta.url));
const FACTS = join(here, "../../.agent/knowledge/facts/call-budget.md");
const NO_FACTS = existsSync(FACTS) ? false : ".agent is not in this checkout (the public repository has none)";
const read = (name: string): string => readFileSync(join(here, name), "utf8");

/** The index just past the quoted text that starts at `i` (a template's `${...}` is skipped whole). */
function skipQuoted(src: string, i: number): number {
  const quote = src[i];
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") { j++; continue; }
    if (c === quote) return j + 1;
    if (quote === "`" && c === "$" && src[j + 1] === "{") j = skipBalanced(src, j + 2) - 1;
  }
  throw new Error(`unclosed string at ${i}`);
}

/** The index just past the bracket that closes the one open before `i` (strings inside are skipped whole). */
function skipBalanced(src: string, i: number): number {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '"' || c === "'" || c === "`") { j = skipQuoted(src, j) - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) return j + 1;
      depth--;
    }
  }
  throw new Error(`unclosed bracket at ${i}`);
}

/** The top-level arguments of the call whose `(` is just before `i`. */
function callArgs(src: string, i: number): string[] {
  const args: string[] = [];
  let start = i;
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '"' || c === "'" || c === "`") { j = skipQuoted(src, j) - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) {
        args.push(src.slice(start, j));
        return args;
      }
      depth--;
    } else if (c === "," && depth === 0) {
      args.push(src.slice(start, j));
      start = j + 1;
    }
  }
  throw new Error(`unclosed call at ${i}`);
}

/** The reason id (the second argument) of every `new SendBack(`; a reason that is not a plain string throws. */
function sendBackReasons(src: string): string[] {
  const reasons: string[] = [];
  for (const m of src.matchAll(/new SendBack\(/g)) {
    const reason = /^\s*(["'])([^"'\\`$]*)\1\s*$/.exec(callArgs(src, m.index + m[0].length)[1] ?? "");
    if (!reason) throw new Error(`SendBack at ${m.index} has no plain string reason`);
    reasons.push(reason[2]);
  }
  return reasons;
}

/** The anchor ids of the facts table: the first cell of each row, backticks removed. */
function factRows(): string[] {
  return readFileSync(FACTS, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) => line.split("|")[1].trim().replace(/`/g, ""))
    .filter((cell) => cell !== "" && cell !== "anchor" && !/^:?-+:?$/.test(cell));
}

function duplicates(list: readonly string[]): string[] {
  const seen = new Set<string>();
  return list.filter((item) => (seen.has(item) ? true : (seen.add(item), false)));
}

const llmMind = read("llm-mind.ts");
const modelAsk = read("model-ask.ts");
const stepNotices = read("land/plot-step-notice.ts");
const chatChecks = read("chat-reply-checks.ts");
const workSendBacks = read("work-send-backs.ts");
const secondLook = read("second-look.ts");
const situations = read("agent/situations.ts");
const situationHost = read("agent/situation-host.ts");

/** Every call source: SendBack reasons, situation kinds, the tiers of `this.ask(`, the host's re-asks, the repair round. */
const SOURCES: string[] = [
  ...sendBackReasons(llmMind),
  ...sendBackReasons(stepNotices),
  ...sendBackReasons(chatChecks),
  ...sendBackReasons(workSendBacks),
  ...sendBackReasons(secondLook),
  ...[...(/export type SituationKind\s*=([^;]*);/.exec(situations)?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]),
  // A tier is one source however many places ask it (the conversation tier has two).
  ...new Set([...llmMind.matchAll(/this\.ask\("([a-z_]+)"/g)].map((m) => m[1])),
  ...["refuseWithheld", "modelRetryDelay", "stopWorkCall"].filter((name) => new RegExp(`\\b${name}\\b`).test(situationHost)),
  ...(/const REPAIR_ROUNDS\b/.test(modelAsk) ? ["REPAIR_ROUNDS"] : []),
];

test("every call source has a budget row", { skip: NO_FACTS }, () => {
  const rows = new Set(factRows());
  const missing = SOURCES.filter((source) => !rows.has(source));
  assert.deepEqual(missing, [], `${missing.length} of ${SOURCES.length} call sources have no row in call-budget.md`);
});

test("a row names a source that exists", { skip: NO_FACTS }, () => {
  const sources = new Set(SOURCES);
  const orphans = factRows().filter((row) => !sources.has(row));
  assert.deepEqual(orphans, [], "rows with no call source in the code");
});

test("anchors are unique", () => {
  assert.deepEqual(duplicates(SOURCES), [], "two call sources share one anchor");
});

test("a SendBack with a plain string argument is found", () => {
  const planted = 'if (x) throw new SendBack(`a ${b ? "c" : ""}, d`, "planted-id");\nthrow new SendBack("e, f", \'other-id\');';
  assert.deepEqual(sendBackReasons(planted), ["planted-id", "other-id"]);
});

test("two SendBack with one id are seen as one anchor twice", () => {
  const planted = 'throw new SendBack("x", "same-id");\nthrow new SendBack("y", "same-id");';
  assert.deepEqual(duplicates(sendBackReasons(planted)), ["same-id"]);
});

test("the situation kinds, the tiers and the repair round are found", () => {
  assert.deepEqual(
    SOURCES.filter((source) => ["night", "bedtime", "respawn", "low_health", "hungry"].includes(source)),
    ["night", "bedtime", "respawn", "low_health", "hungry"],
  );
  assert.deepEqual(
    SOURCES.filter((source) => ["sign", "chat", "work", "goal", "narrate"].includes(source)),
    ["chat", "sign", "work", "goal", "narrate"],
  );
  assert.ok(SOURCES.includes("REPAIR_ROUNDS"));
});
