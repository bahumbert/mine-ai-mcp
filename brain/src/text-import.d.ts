// import text from "./x.txt" with { type: "text" } gives the file's text: Bun reads it, the setup's bundle inlines it (no .txt ships beside the bundle).
declare module "*.txt" {
  const text: string;
  export default text;
}
