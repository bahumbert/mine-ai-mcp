/** A carried stack; `durability` only for items that wear out (tools, armour), as the runtime reports it. */
export interface CarriedStack {
  readonly name: string;
  readonly count: number;
  readonly durability?: { readonly remaining: number; readonly maximum: number } | null;
  /** The item's families (`sword`, `food`...) as the runtime reports them; `status()` always sets it, `[]` when the item has none or the runtime is older. Optional so hand-built stacks need not list it. */
  readonly families?: readonly string[];
  /** Where the stack sits as the runtime reports it: `main` and `hotbar` take a slot of the 36, `head`, `torso`, `legs`, `feet` and `off-hand` do not; undefined for hand-built stacks and older runtimes. */
  readonly location?: string;
}

/** A tool with this share of its uses left or fewer is nearly worn out. */
const WORN_SHARE = 0.1;
/** ... or with this many uses left or fewer, whatever its tier. */
const WORN_USES = 16;

/** Whether a carried stack is nearly worn out: no durability is not worn; else its uses left are at most the larger of {@link WORN_USES} and {@link WORN_SHARE} of its maximum. */
export function nearlyWorn(stack: Pick<CarriedStack, "durability">): boolean {
  const durability = stack.durability;
  return !!durability && durability.remaining <= Math.max(WORN_USES, durability.maximum * WORN_SHARE);
}
