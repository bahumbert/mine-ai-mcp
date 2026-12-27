// Who follows whom among the bots of one brain: two who follow each other both stand still (live run 19).

/** The register of the follow steps running now, one for all the bots of a brain. */
export class Follows {
  /** By follower (lower case): the one it follows now. */
  private readonly targets = new Map<string, { readonly target: string }>();

  /**
   * Notes that `follower` now follows `target`, and returns the call that ends it. Null when `target` already follows
   * `follower`, itself or through others: nothing is noted. Names that follow nobody here (players) end the chain.
   */
  start(follower: string, target: string): (() => void) | null {
    const me = follower.toLowerCase();
    const entry = { target: target.toLowerCase() };
    if (entry.target === me) return () => {};
    for (let next = this.targets.get(entry.target); next !== undefined; next = this.targets.get(next.target)) {
      if (next.target === me) return null;
    }
    this.targets.set(me, entry);
    // Only its own note: a later follow of the same bot may have replaced it.
    return () => { if (this.targets.get(me) === entry) this.targets.delete(me); };
  }
}
