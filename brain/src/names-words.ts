// How a text the model reads lists names. A leaf module: the prompt texts `actions.ts` imports may use it.

/** "Server", "Server and Tom", "Server, Tom and Mia" (or "or"). */
export function namesWords(names: readonly string[], joiner: "and" | "or"): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} ${joiner} ${names.at(-1)}`;
}
