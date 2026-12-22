import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import { navigationFeet } from "../world/block-geometry.js";
import {
  activationGroupAt,
  type BlockPosition,
  type NavigationObservation,
  type Position3,
  type WorldView,
} from "../world/world.js";
import type { LeftOpenPassages } from "./left-open-passages.js";

export interface OpenedPassage {
  readonly group: string;
  readonly position: BlockPosition;
  readonly cells: readonly BlockPosition[];
}

export interface UnrestoredPassage {
  readonly position: BlockPosition;
  readonly observation: string;
}

/**
 * The doorway at `position` when its loaded block is an openable one in the given state (either half of a door names the whole
 * door; a gate is one cell), else null. `closedAt` and `openPassageAt` are this with `open` false and true.
 */
function passageAt(world: WorldView, position: BlockPosition, open: boolean): OpenedPassage | null {
  const block = world.blockAt(position.x, position.y, position.z);
  const group = activationGroupAt(block, position);
  if (block.kind !== "loaded" || !block.traits.openable || Boolean(block.traits.open) !== open || group === null) return null;
  const lower = { ...position, y: position.y - (block.traits.upperHalf ? 1 : 0) };
  const upper = { ...lower, y: lower.y + 1 };
  const cells = [lower];
  if (activationGroupAt(world.blockAt(upper.x, upper.y, upper.z), upper) === group) cells.push(upper);
  return { group, position: lower, cells };
}

/** The open doorway at `position` (`passageAt`, open): what a caller that opened a gate itself hands the navigator (`Navigator.keepLeftOpen`). */
export function openPassageAt(world: WorldView, position: BlockPosition): OpenedPassage | null {
  return passageAt(world, position, true);
}

/**
 * Doors opened by one navigation run, retained across route invalidation and replanning. A run also
 * inherits the gates the previous run of its navigator left open (`leftOpen`): it closes them, but owes
 * none of them, and hands back the ones it did not close at its end. A run with `takes` false inherits
 * none of them (it closes none, so a flee or a fight never stops for another run's gate), and still
 * hands back the gates it opened itself.
 */
export class OpenedPassages {
  readonly #opened = new Map<string, { passage: OpenedPassage; state: "opening" | "open"; inherited: boolean }>();
  readonly #leftOpen: LeftOpenPassages | undefined;
  #inheritedClosed = 0;
  #handedOff = false;

  constructor(
    readonly world: WorldView,
    readonly dimension: string,
    leftOpen?: LeftOpenPassages,
    takes = true,
  ) {
    this.#leftOpen = leftOpen;
    if (!takes) return;
    for (const { passage, state } of leftOpen?.take(dimension) ?? []) {
      if (!this.#gone(passage)) this.#opened.set(passage.group, { passage, state, inherited: true });
    }
  }

  get hasOpened(): boolean {
    return this.#opened.size > 0;
  }

  /** Inherited gates this run closed, confirmed: the count the run's evidence reports. */
  get inheritedClosed(): number {
    return this.#inheritedClosed;
  }

  isInherited(passage: OpenedPassage): boolean {
    return this.#opened.get(passage.group)?.inherited === true;
  }

  /** A run that cannot close an inherited gate (its close failed) stops owing it. */
  forget(passage: OpenedPassage): void {
    if (this.isInherited(passage)) this.#opened.delete(passage.group);
  }

  /**
   * Called once when the run ends: its gates still open go back to the registry, except those whose loaded
   * cells read closed or hold another block. After a dimension change the world is not this dimension's,
   * so nothing is judged: the next run drops any gate that is closed when it reads it.
   */
  handOff(observed: NavigationObservation): void {
    if (this.#handedOff) return;
    this.#handedOff = true;
    if (!this.#leftOpen) return;
    const trusted = observed.dimension === this.dimension;
    this.#leftOpen.keep(
      [...this.#opened.values()]
        .filter(({ passage }) => !(trusted && this.#gone(passage)))
        .map(({ passage, state }) => ({ passage, dimension: this.dimension, state })),
    );
  }

  /** Some loaded cell of the gate reads closed or holds another block: nothing of it is left to close. */
  #gone(passage: OpenedPassage): boolean {
    return passage.cells.some((position) => {
      const block = this.world.blockAt(position.x, position.y, position.z);
      return block.kind === "loaded" && (activationGroupAt(block, position) !== passage.group || !block.traits.open);
    });
  }

  closedAt(position: BlockPosition): OpenedPassage | null {
    return passageAt(this.world, position, false);
  }

  /** Called only after the activation was issued, including an acknowledgement arriving after cancellation. */
  remember(passage: OpenedPassage | null): void {
    if (passage) this.#opened.set(passage.group, { passage, state: "opening", inherited: false });
  }

  #obstruction(passage: OpenedPassage, observed: NavigationObservation): string | null {
    if (observed.dimension !== this.dimension) return "The bot changed dimension.";
    for (const position of passage.cells) {
      const block = this.world.blockAt(position.x, position.y, position.z);
      if (block.kind === "unloaded") return "The doorway is no longer loaded.";
      if (activationGroupAt(block, position) !== passage.group) return "The doorway blocks changed.";
      if (!block.traits.open) return "The doorway is only partially confirmed open.";
    }
    // Wait until the entire body has cleared the passage, not merely the thin
    // closed collision plane. This also leaves an occupied gate open.
    if (this.#occupies(passage, observed.position, 0.6, 1.8)) return "The bot still occupies the doorway.";
    if (
      [...observed.entities.values()].some((entity) =>
        this.#occupies(passage, entity.position, entity.width, entity.height),
      )
    )
      return "An entity occupies the doorway.";
    // Survival block interaction reach; do not walk back or extend a completed route to close a door.
    if (
      Math.hypot(
        observed.position.x - passage.position.x - 0.5,
        observed.position.y + STANDING_EYE_HEIGHT - passage.position.y - 0.5,
        observed.position.z - passage.position.z - 0.5,
      ) > 4.5
    )
      return "The doorway is outside interaction reach.";
    return null;
  }

  #occupies(passage: OpenedPassage, position: Position3, width: number, height: number): boolean {
    return passage.cells.some(
      (cell) =>
        position.x + width / 2 > cell.x &&
        position.x - width / 2 < cell.x + 1 &&
        position.z + width / 2 > cell.z &&
        position.z - width / 2 < cell.z + 1 &&
        position.y + height > cell.y &&
        position.y < cell.y + (passage.cells.length === 1 ? 1.5 : 1),
    );
  }

  /** Finish fitting inside the reached stance; never move out of a doorway's own cell for cleanup. */
  clearanceCell(observed: NavigationObservation, requiredCells: readonly BlockPosition[] = []): BlockPosition | null {
    this.#refresh(observed);
    if (observed.dimension !== this.dimension || observed.stance !== "supported") return null;
    const cell = navigationFeet(observed.position, true);
    const center = { x: cell.x + 0.5, y: observed.position.y, z: cell.z + 0.5 };
    const passages = [...this.#opened.values()].filter(
      (entry) => entry.state === "open" && !entry.inherited && !this.#required(entry.passage, requiredCells),
    );
    return passages.some(({ passage }) => this.#occupies(passage, observed.position, 0.6, 1.8)) &&
      passages.every(({ passage }) => !this.#occupies(passage, center, 0.6, 1.8))
      ? cell
      : null;
  }

  #refresh(observed: NavigationObservation): void {
    if (observed.dimension !== this.dimension) return;
    for (const [group, entry] of this.#opened) {
      const { passage } = entry;
      if (
        passage.cells.some((position) => {
          const block = this.world.blockAt(position.x, position.y, position.z);
          return block.kind === "loaded" && activationGroupAt(block, position) === group && block.traits.open;
        })
      )
        entry.state = "open";
      if (
        entry.state === "open" &&
        passage.cells.every((position) => {
          const block = this.world.blockAt(position.x, position.y, position.z);
          return block.kind === "loaded" && activationGroupAt(block, position) === group && !block.traits.open;
        })
      ) {
        this.#opened.delete(group);
        if (entry.inherited) this.#inheritedClosed += 1;
      }
    }
  }

  #required(passage: OpenedPassage, cells: readonly BlockPosition[]): boolean {
    return passage.cells.some((door) =>
      cells.some((cell) => cell.x === door.x && cell.y === door.y && cell.z === door.z),
    );
  }

  nextToClose(observed: NavigationObservation, requiredCells: readonly BlockPosition[] = []): OpenedPassage | null {
    this.#refresh(observed);
    return (
      [...this.#opened.values()].find(
        ({ passage, state }) =>
          state === "open" && !this.#required(passage, requiredCells) && this.#obstruction(passage, observed) === null,
      )?.passage ?? null
    );
  }

  pending(observed: NavigationObservation): readonly UnrestoredPassage[] {
    this.#refresh(observed);
    return [...this.#opened.values()].filter((entry) => !entry.inherited).map(({ passage, state }) => ({
      position: passage.position,
      observation:
        state === "opening"
          ? "Opening was issued but has not been confirmed."
          : (this.#obstruction(passage, observed) ?? "The doorway has not been confirmed closed."),
    }));
  }

  /** Reuse the executor's confirmed activation operation for restoration of every door half. */
  closingStep(
    passage: OpenedPassage,
    step: PlannedStep,
  ): PlannedStep & {
    readonly operations: readonly [Extract<PlannedOperation, { kind: "activate" }>];
  } {
    return this.#activationStep(passage, step, "close");
  }

  /**
   * A closed door or gate in a cell the body stands in, or null. Search plans
   * only the cells a movement enters, so a body that starts inside a closed
   * doorway — its own house's, a door shut on it — would walk into the door's
   * thin closed plane and never arrive. The executor opens it first, and the
   * passage is remembered and closed again once the body has cleared it.
   */
  occupiedClosed(feet: BlockPosition): OpenedPassage | null {
    return this.closedAt(feet) ?? this.closedAt({ x: feet.x, y: feet.y + 1, z: feet.z });
  }

  /** The activation that opens a doorway the body stands in before a step walks out of it. */
  openingStep(
    passage: OpenedPassage,
    step: PlannedStep,
  ): PlannedStep & {
    readonly operations: readonly [Extract<PlannedOperation, { kind: "activate" }>];
  } {
    return this.#activationStep(passage, step, "open");
  }

  #activationStep(
    passage: OpenedPassage,
    step: PlannedStep,
    to: "open" | "close",
  ): PlannedStep & {
    readonly operations: readonly [Extract<PlannedOperation, { kind: "activate" }>];
  } {
    const opening = to === "open";
    return {
      ...step,
      id: `${step.id}:${to}:${passage.group}`,
      cost: { expectedTicks: 1, breakPenalty: 0, placementPenalty: 0, hazardPenalty: 0, total: 1 },
      operations: [
        {
          kind: "activate",
          position: passage.position,
          before: {
            description: opening ? "closed passage" : "open passage",
            matches: (block) => block.kind === "loaded" && block.traits.openable && block.traits.open !== opening,
          },
          after: {
            description: opening ? "open passage" : "closed passage",
            matches: (block) => block.kind === "loaded" && block.traits.openable && block.traits.open === opening,
          },
        },
      ],
      effects: passage.cells.map((position) => {
        const block = this.world.blockAt(position.x, position.y, position.z);
        if (block.kind !== "loaded") throw new Error("Activation target became unloaded.");
        return { kind: "activate", position, stateId: block.stateId };
      }),
    };
  }
}
