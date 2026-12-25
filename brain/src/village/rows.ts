// The land rows a village move writes and releases (collaboration S1, spec D3-D4): the cards told by the members and the
// pending partner, and the mover's rows of a dropped move. Writes run one after the other; a failure is logged.
import { PLOT_CONTACT, plotGap, sameOwner, sharedSide } from "../../../src/world/plots.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { plotOf, sameCentre, sameDimension } from "../land/plots.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { writeCard, type LandCard } from "./card.ts";
import type { VillageDeps } from "./controller.ts";
import { memberHouses, villageMembers, type LandWriter } from "./land.ts";

export class VillageRows {
  /** What each card was last written from: an unchanged card with an unchanged village writes nothing again. */
  private readonly written = new Map<string, string>();
  private applying: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: Pick<VillageDeps, "self" | "board" | "runtime" | "memory" | "log">) {}

  /** Forgets what was written, so the next cards are applied again (a dropped move changes what a card gives). */
  forget(): void {
    this.written.clear();
  }

  /** Writes the cards told by `owners` in the dimension the bot stands in; `moveTo` is the host this bot moves to. */
  writeCards(dimension: string, told: () => { readonly owners: readonly string[]; readonly moveTo: string | null }): Promise<void> {
    this.queue(async () => {
      const { owners, moveTo } = told();
      for (const owner of owners) await this.writeCardOf(owner, moveTo !== null && sameOwner(moveTo, owner), dimension);
    });
    return this.applying.then(() => undefined);
  }

  /**
   * The mover's own home plot on the host's land, reserved for the new house: a home plot touching a village row that is not
   * the one of `from`, its home when the move was agreed (the new house may be its home before its claim is written).
   */
  homePlotReserved(dimension: string, from: Position | null): boolean {
    const { memory: { areas }, self } = this.deps;
    const rows = areas.filter((area) => area.village === true);
    return areas.some((area) => area.plot?.kind === "home" && sameOwner(area.owner, self)
      && (from === null || !sameCentre(area.plot.centre, from))
      && rows.some((row) => sameDimension(area, row.dimension ?? dimension) && (plotGap(area, row) === -1 || sharedSide(area, row) >= PLOT_CONTACT)));
  }

  /** Releases the village rows written for a dropped move, keeping the house rows a claim near the bot's own land keeps. */
  releaseMove(dimension: string): void {
    this.queue(async () => {
      const { memory, self } = this.deps;
      const own = memory.areas.flatMap((area) => (sameOwner(area.owner, self) ? plotOf(area) ?? [] : []));
      const kept = memberHouses({ land: own, claims: memory.claims, self, dimension });
      // A seen row (a sign's land, not told to the store) is not this bot's to give back: only its owner may open it.
      for (const row of memory.areas.filter((area) => area.village === true && area.seen !== true)) {
        if (kept.some((house) => sameOwner(house.owner, row.owner) && holdsDoor(row, house.door))) continue;
        await this.release(row);
      }
    });
  }

  private async writeCardOf(owner: string, mover: boolean, dimension: string): Promise<void> {
    const { board, memory, self, runtime, log } = this.deps;
    const card = board.cardOf(self, owner);
    if (card === null) return;
    // Only the mover takes homes from a card (they are not yet on the land to see); everyone else learns a home from its sign.
    const used: LandCard = mover ? { ...card, temporary: false } : { ...card, door: null, houses: [] };
    const signature = JSON.stringify([used, mover, villageMembers(memory.areas, self)]);
    if (this.written.get(owner.toLowerCase()) === signature) return;
    const writer: LandWriter = { runtime, areas: memory.areas, self, dimension, log };
    if ((await writeCard(writer, used)) === "kept") return;
    await this.releaseUntold(card, dimension);
    this.written.set(owner.toLowerCase(), signature);
  }

  /** Releases the village farms and pens of a card's owner, in its dimension, that the card no longer lists. */
  private async releaseUntold(card: LandCard, dimension: string): Promise<void> {
    if (!sameDimensionName(card.dimension, dimension)) return;
    for (const row of [...this.deps.memory.areas]) {
      const { plot } = row;
      if (row.village !== true || row.seen === true || plot === undefined || (plot.kind !== "farm" && plot.kind !== "pen") || !sameOwner(row.owner, card.owner) || !sameDimension(row, dimension)) continue;
      if (!card.plots.some((told) => sameOwner(told.owner, row.owner) && told.kind === plot.kind && sameCentre(told.centre, plot.centre))) await this.release(row);
    }
  }

  private async release(row: ProtectedArea): Promise<void> {
    const outcome = await this.deps.runtime.unprotectRegion(row.regionId);
    if (outcome.status === "failed") {
      this.deps.log(`village: could not release ${row.owner}'s row #${row.regionId}: ${outcome.error}`);
      return;
    }
    const at = this.deps.memory.areas.indexOf(row);
    if (at !== -1) this.deps.memory.areas.splice(at, 1);
  }

  private queue(step: () => Promise<void>): void {
    this.applying = this.applying.then(step).catch((error: unknown) => this.deps.log(`village: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/** Whether a row is the house of `door`: a home plot centred on it, or a box holding it. */
function holdsDoor(row: ProtectedArea, door: Position): boolean {
  if (row.plot !== undefined) return row.plot.kind === "home" && sameCentre(row.plot.centre, door);
  return door.x >= row.min.x && door.x <= row.max.x && door.z >= row.min.z && door.z <= row.max.z;
}
