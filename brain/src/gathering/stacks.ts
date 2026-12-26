// The shape of an inventory's stacks and how many of an item are carried.

export type Stacks = readonly { readonly name: string; readonly count: number; readonly families?: readonly string[] }[];

export function carried(inventory: Stacks, item: string): number {
  return inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
}

/** The bag as the runtime reports it now, or null when the read fails (the caller then does without the bag). */
export function readBag(runtime: { status(): Promise<{ readonly inventory: Stacks }> }): Promise<Stacks | null> {
  return runtime.status().then((status) => status.inventory, () => null);
}
