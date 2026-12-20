// A text import, not a file read: the setup's bundle inlines it (a bundled module has no `family-safe.txt` beside it).
// `import text from "./x.txt" with { type: "text" }` gives the file's text (Bun reads it and the setup's bundle inlines it).
declare module "*.txt" {
  const text: string;
  export default text;
}
