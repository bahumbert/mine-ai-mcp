/**
 * What a test file's source text reads, as the key and the audit of `verdict-key.ts` see it: the environment names it names
 * (`process.env.A`, `env["B"]`, `const { C, D: x = "y" } = env`) and its path literals (each string holding a `/`, the first
 * argument of a file call, each run of quoted arguments of a `join(` or `resolve(`). Pure text: no file is read here.
 */
import { posix } from "node:path";

const ENV_NAME_READ = /(?:\benv|\.env)(?:\?\.|\.|\?\.\[|\[)["']?([A-Z][A-Z0-9_]*)/gu;
const ENV_NAME_LITERAL = /["'`]([A-Z][A-Z0-9_]{2,})["'`]/gu;
/** `{ A, B: x = "y", ...rest } = env` (also `process.env`, `Bun.env`, `import.meta.env`, with a type annotation or not). */
const ENV_DESTRUCTURING = /\{((?:[^{}]|\{[^{}]*\})*)\}\s*(?::[^=]*?)?=\s*(?:process\.env|Bun\.env|import\.meta\.env|\benv)\b/gu;
/** A string (kept), or a comment (replaced by a space), in a destructuring's braces: a comment never names a key. */
const STRING_OR_COMMENT = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/u;
/** A zero-width match at each quote that opens a string holding a `/`: no quote is consumed, so no literal is lost. */
const PATH_LITERAL = /(?=["'`]([^"'`\n]*\/[^"'`\n]*)["'`])/gu;
/** The quoted first argument of a file call, whatever it holds: `existsSync("x")`, `statSync(`, `readFileSync(`, `Bun.file(`. */
const FILE_API_FIRST_ARG = /(?<![\w$])(?:existsSync|statSync|readFileSync|Bun\.file)\(\s*(["'`])([^"'`\\\n]*)\1\s*[,)]/gu;
/** A `join(` or `resolve(` call: bare, `path.` or `posix.`; not a method of another object (`x.join(`, `Promise.resolve(`). */
const JOIN_CALL = /(?<![\w$.])(?:(?:path|posix)\.)?(?:join|resolve)\(/gu;
const QUOTED_ARG = /^(["'`])([^"'`\\\n]*)\1$/u;

/** The environment names a source text reads, as written in it (not yet unique), in source order. */
export function envNamesIn(source: string): string[] {
  return [
    ...[...source.matchAll(ENV_NAME_READ), ...source.matchAll(ENV_NAME_LITERAL)].map((match) => match[1]!),
    ...destructuredEnvNames(source),
  ];
}

/** The upper-case keys a destructuring of the environment names (`const { A, B: x = "y", ...rest } = env`), in source order. */
function destructuredEnvNames(source: string): string[] {
  return [...source.matchAll(ENV_DESTRUCTURING)].flatMap((match) =>
    match[1]!
      .replace(STRING_OR_COMMENT, (_comment: string, string?: string) => string ?? " ")
      .split(",")
      .map((part) => part.trim().split(/[:=]/u)[0]!.trim())
      .filter((name) => ENV_NAME.test(name)),
  );
}

/**
 * The path literals of a source text: each string holding a `/`, the first argument of a file call, and each run of
 * quoted arguments of a `join(` or `resolve(` call. A template with a `${` is no literal.
 */
export function literalsOf(source: string): string[] {
  const found = [
    ...[...source.matchAll(PATH_LITERAL)].map((match) => match[1]!),
    ...[...source.matchAll(FILE_API_FIRST_ARG)].map((match) => match[2]!),
    ...joinRunsIn(source),
  ];
  return found.filter((literal) => !literal.includes("${"));
}

/** Each run of consecutive quoted arguments of a `join(` or `resolve(` call, joined with `posix.join`, in source order. */
function joinRunsIn(source: string): string[] {
  const found: string[] = [];
  for (const call of source.matchAll(JOIN_CALL)) {
    let run: string[] = [];
    for (const arg of argumentsFrom(source, call.index! + call[0].length)) {
      const quoted = QUOTED_ARG.exec(arg)?.[2];
      if (quoted !== undefined && !quoted.includes("${")) {
        run.push(quoted);
        continue;
      }
      if (run.length > 0) found.push(posix.join(...run));
      run = [];
    }
    if (run.length > 0) found.push(posix.join(...run));
  }
  return found;
}

/** The arguments of a call whose `(` ends just before `start`, split at the commas of its own depth; a string is never split. */
function argumentsFrom(source: string, start: number): string[] {
  const args: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  for (let index = start; index < source.length; index++) {
    const char = source[index]!;
    if (quote !== null) {
      current += char;
      if (char === "\\") current += source[++index] ?? "";
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      // A line comment: no argument, quote or comma in it counts; its newline stays as white space.
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end - 1;
      current += " ";
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 1;
      current += " ";
      continue;
    }
    if (char === ")" && depth === 0) break;
    if (char === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    current += char;
  }
  args.push(current.trim());
  return args.filter((arg) => arg !== "");
}
