import { monotonicNow } from "../../utils/monotonic-clock.js";
import { STANDING_EYE_HEIGHT } from "../../world/block-visibility.js";
import type { ServerTickDeadline } from "../../world/world-age.js";
import type { PlannedOperation, PlannedStep } from "../movements/movement.js";
import { navigationFeet } from "../world/block-geometry.js";
import {
  activationGroupAt,
  type BlockPosition,
  type NavigationObservation,
  type Position3,
  type WorldView,
} from "../world/world.js";
import { useDeadline, useMayBeQueued, type LeftOpenEntry, type LeftOpenPassages, type PassageState } from "./left-open-passages.js";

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

/** The open doorway at `position` (`passageAt`, open). */
export function openPassageAt(world: WorldView, position: BlockPosition): OpenedPassage | null {
  return passageAt(world, position, true);
}

/** A gate a caller left (`Navigator.keepLeftOpen`): `unanswered` names a use of it the server has not answered, so the gate may still turn. */
export type LeftGate = BlockPosition & { readonly unanswered?: "opening" | "closing" };

/**
 * What the navigator keeps of a gate a caller left, or null: an open one; one that still reads shut whose opening use has no answer; one that
 * still reads open whose closing use has none (it gets no second use until the answer or the deadline). A cell with no loaded openable block,
 * and a shut one with no opening to wait for, is not kept.
 */
export function leftPassage(world: WorldView, { unanswered, ...gate }: LeftGate, readAge: () => number | null | undefined): Omit<LeftOpenEntry, "dimension"> | null {
  const open = openPassageAt(world, gate);
  if (open) return unanswered === "closing" ? { passage: open, state: "closing", due: useDeadline(readAge) } : { passage: open, state: "open" };
  const shut = unanswered === "opening" ? passageAt(world, gate, false) : null;
  return shut && { passage: shut, state: "opening", due: useDeadline(readAge) };
}

/**
 * When an unanswered use stops being awaited: "deadline", its ticks or the real-time backstop (a run's own hold); "server-ticks", only the world's
 * ticks (a sender outside a run, which a stalled server must not let send a second use).
 */
export type UseExpiry = "deadline" | "server-ticks";

/** A doorway a run knows: the one it opened or inherited, its state and how long its unanswered use is waited for. */
interface Tracked {
  readonly passage: OpenedPassage;
  state: PassageState;
  due?: ServerTickDeadline;
  readonly inherited: boolean;
}

/**
 * Doors opened by one navigation run, retained across route invalidation and replanning. A run also
 * inherits the gates the previous run of its navigator left open (`leftOpen`): it closes them, but owes
 * none of them, and hands back the ones it did not close at its end. A run with `takes` false inherits
 * none of them (it closes none, so a flee or a fight never stops for another run's gate), and still
 * hands back the gates it opened itself.
 */
export class OpenedPassages {
  readonly #opened = new Map<string, Tracked>();
  readonly #leftOpen: LeftOpenPassages | undefined;
  #inheritedClosed = 0;
  #handedOff = false;

  constructor(
    readonly world: WorldView,
    readonly dimension: string,
    leftOpen?: LeftOpenPassages,
    takes = true,
    /** The server's world age, which an unanswered use's deadline counts on; unknown, the deadline counts real time. */
    readonly readAge: () => number | null | undefined = () => undefined,
  ) {
    this.#leftOpen = leftOpen;
    if (!takes) return;
    for (const { passage, state, due } of leftOpen?.take(dimension) ?? []) {
      const entry: Tracked = { passage, state, due, inherited: true };
      if (!this.#gone(entry)) this.#opened.set(passage.group, entry);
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
   * cells read closed or hold another block with no use of theirs still waited for. After a dimension change
   * the world is not this dimension's, so nothing is judged: the next run judges each when it takes it.
   */
  handOff(observed: NavigationObservation): void {
    if (this.#handedOff) return;
    this.#handedOff = true;
    if (!this.#leftOpen) return;
    const trusted = observed.dimension === this.dimension;
    this.#leftOpen.keep(
      [...this.#opened.values()]
        .filter((entry) => !(trusted && this.#gone(entry)))
        .map(({ passage, state, due }) => ({ passage, dimension: this.dimension, state, ...(due && { due }) })),
    );
  }

  /** Some loaded cell of the gate reads closed or holds another block, and no use may still turn it: nothing of it is left to close. */
  #gone(entry: Tracked): boolean {
    return !this.#awaited(entry) && entry.passage.cells.some((position) => {
      const block = this.world.blockAt(position.x, position.y, position.z);
      return block.kind === "loaded" && (activationGroupAt(block, position) !== entry.passage.group || !block.traits.open);
    });
  }

  /** A use sent and not answered: the gate does not read what it asked, and `expiry` has not ended the wait. */
  #awaited(entry: Tracked | LeftOpenEntry, expiry: UseExpiry = "deadline"): boolean {
    const { due } = entry;
    if (due === undefined || this.#answered(entry)) return false;
    return expiry === "server-ticks" ? useMayBeQueued(due, monotonicNow()) : !due.passed(monotonicNow());
  }

  /** The gate reads what the entry's use asked. */
  #answered({ passage, state }: Tracked | LeftOpenEntry): boolean {
    return state === "opening" ? this.#someOpen(passage) : passage.cells.every((cell) => this.#reads(passage, cell, false));
  }

  /**
   * A use of the passage at `position` was sent and its answer is still waited for, by this run or one whose gate this run has not taken: nobody
   * sends a use of it meanwhile (the server toggles a door on every use, so a second one shuts what the first opened).
   */
  awaitsUse(position: BlockPosition, expiry: UseExpiry = "deadline"): boolean {
    const own = [...this.#opened.values()];
    const handed = this.#leftOpen?.peek(this.dimension) ?? [];
    return [...own, ...handed].some((entry) => this.#required(entry.passage, [position]) && this.#awaited(entry, expiry));
  }

  /**
   * Forgets the answered uses of the passage at `position`, this run's and the registry's: somebody toggling the gate later must not make one
   * unanswered again. A sender calls it right before a use of its own.
   */
  settle(position: BlockPosition): void {
    const settled = (entry: Tracked | LeftOpenEntry) => entry.due !== undefined && this.#required(entry.passage, [position]) && this.#answered(entry);
    for (const [group, entry] of this.#opened) if (settled(entry)) this.#opened.delete(group);
    this.#leftOpen?.drop(this.dimension, settled);
  }

  #reads(passage: OpenedPassage, cell: BlockPosition, open: boolean): boolean {
    const block = this.world.blockAt(cell.x, cell.y, cell.z);
    return block.kind === "loaded" && activationGroupAt(block, cell) === passage.group && Boolean(block.traits.open) === open;
  }

  #someOpen(passage: OpenedPassage): boolean {
    return passage.cells.some((cell) => this.#reads(passage, cell, true));
  }

  closedAt(position: BlockPosition): OpenedPassage | null {
    return passageAt(this.world, position, false);
  }

  /** Called only after the activation was issued, including an acknowledgement arriving after cancellation. `awaited` false: its answer is waited for no more. */
  remember(passage: OpenedPassage | null, awaited = true): void {
    if (passage) this.#opened.set(passage.group, { passage, state: "opening", due: awaited ? useDeadline(this.readAge) : undefined, inherited: false });
  }

  /**
   * Read before a use at `position` is sent; the returned call notes it once it was issued: an opening the run now owes, or the close of one it
   * knows. A use the run already waited out (an expired confirmation, far past `useDeadline`) is waited for no more: the loaded block is the truth.
   */
  useAt(position: BlockPosition): (awaited?: boolean) => void {
    const shut = this.closedAt(position);
    const open = shut ? null : openPassageAt(this.world, position);
    return (awaited = true) => {
      this.remember(shut, awaited);
      const closing = awaited && open && this.#opened.get(open.group);
      if (closing) Object.assign(closing, { state: "closing", due: useDeadline(this.readAge) });
    };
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
      if (this.#awaited(entry)) continue;
      const { passage, state } = entry;
      // A shut the run has stopped waiting for may still sit in a stalled server's queue: its deadline stays for a sender outside the run (`awaitsUse`).
      if (this.#someOpen(passage)) Object.assign(entry, { state: "open", due: state === "opening" ? undefined : entry.due });
      else if (passage.cells.every((cell) => this.#reads(passage, cell, false))) {
        this.#opened.delete(group);
        // An opening that never took is nobody's close.
        if (entry.inherited && state !== "opening") this.#inheritedClosed += 1;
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
          : state === "closing"
          ? "Closing was issued but has not been confirmed."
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
