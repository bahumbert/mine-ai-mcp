// The invitations of players open on the village board (spec players-in-villages D3): one per player and one per inviting
// bot in the whole brain, each open for `startMinutes`. In memory only: a restart drops them and nothing is kept of them.
import { sameOwner } from "../../../src/world/plots.ts";

/** An invitation of `player` by `host` that waits for their answer. */
export interface PlayerInvite {
  readonly id: string;
  readonly host: string;
  readonly player: string;
  /** Whether the host's village voted to invite them. */
  readonly voted: boolean;
  /** Monotonic: open up to and at this time. */
  readonly deadline: number;
}

export class PlayerInvites {
  /** By the invited player's name (lower case). */
  private readonly invites = new Map<string, PlayerInvite>();
  private sequence = 0;

  constructor(private readonly waitMs: number, private readonly now: () => number) {}

  /** Opens an invitation; null when the player has one, or the host has one out. */
  open(host: string, player: string, voted: boolean): PlayerInvite | null {
    if (this.of(player) !== undefined || this.by(host) !== undefined) return null;
    const invite: PlayerInvite = { id: `invite-${++this.sequence}`, host, player, voted, deadline: this.now() + this.waitMs };
    this.invites.set(player.toLowerCase(), invite);
    return invite;
  }

  /** The open invitation of `player`, whoever made it. */
  of(player: string): PlayerInvite | undefined {
    return this.invites.get(player.toLowerCase());
  }

  /** The open invitation `host` made. */
  by(host: string): PlayerInvite | undefined {
    return [...this.invites.values()].find((invite) => sameOwner(invite.host, host));
  }

  /** The time to answer counts from now: the line that invites reached the player now. */
  restart(id: string): void {
    for (const [player, invite] of this.invites) if (invite.id === id) this.invites.set(player, { ...invite, deadline: this.now() + this.waitMs });
  }

  /** Whether its time to be answered is over. */
  over(invite: PlayerInvite): boolean {
    return this.now() > invite.deadline;
  }

  close(id: string): void {
    for (const [player, invite] of this.invites) if (invite.id === id) this.invites.delete(player);
  }

  /** A bot leaves the board: its invitation goes with it. */
  leave(host: string): void {
    const invite = this.by(host);
    if (invite !== undefined) this.close(invite.id);
  }
}
