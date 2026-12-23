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
import { useDeadline, useMayBeQueued, type LeftOpenEntry, type LeftOpenPassages, type PassageUse } from "./left-open-passages.js";

export interface OpenedPassage {
  readonly group: string;
  readonly position: BlockPosition;
  readonly cells: readonly BlockPosition[];
}

/** What `#obstruction` says when another block took the cell: no later run can shut that doorway. */
const GONE_OBSTRUCTION = "The doorway blocks changed.";

export interface UnrestoredPassage {
  readonly position: BlockPosition;
  readonly observation: string;
  /** The cell holds another block now: the door will never be shut by a later run. */
  readonly gone?: true;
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

/**
 * A gate a caller left (`Navigator.keepLeftOpen`): `unanswered` names a use of it the server has not answered, so the gate may still turn.
 * `owed: false`: the caller closes it itself, so the navigator owes no close of it (an opening the caller asked for).
 */
export type LeftGate = BlockPosition & { readonly unanswered?: "opening" | "closing"; readonly owed?: false };

/**
 * What the navigator keeps of a gate a caller left, or null:
 * - open, and its closing use unanswered: owed, with that close awaited;
 * - open, with no use or an unanswered opening: owed, with no use (null when `owed` is false);
 * - shut, and its opening use unanswered: that opening awaited, owed unless `owed` is false;
 * - shut with no such opening: null.
 * A cell with no loaded openable block is not kept either.
 */
export function leftPassage(world: WorldView, { unanswered, owed, ...gate }: LeftGate, readAge: () => number | null | undefined): Omit<LeftOpenEntry, "dimension"> | null {
  const open = openPassageAt(world, gate);
  if (open) {
    if (unanswered === "closing") return { passage: open, owed: true, use: { opens: false, due: useDeadline(readAge) } };
    return owed === false ? null : { passage: open, owed: true };
  }
  const shut = unanswered === "opening" ? passageAt(world, gate, false) : null;
  return shut && { passage: shut, owed: owed !== false, use: { opens: true, due: useDeadline(readAge) } };
}

/** A doorway a run knows: the one it opened or inherited, whether its gate is owed a close, and the use sent to it that may still be answered. */
interface Tracked {
  readonly passage: OpenedPassage;
  owed: boolean;
  use?: PassageUse;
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
    for (const { passage, owed, use } of leftOpen?.take(dimension) ?? []) {
      const entry: Tracked = { passage, owed, ...(use && { use }), inherited: true };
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

  /** Whether the body stands in a doorway this run opened and still owes a close: one of its cells is `feet`. */
  holds(feet: BlockPosition): boolean {
    return [...this.#opened.values()].some((entry) => entry.owed && !entry.inherited && this.#required(entry.passage, [feet]));
  }

  /**
   * A run that cannot close an inherited gate (its close failed) stops owing it. A close it sent and still awaits stays awaited in the
   * registry, so a later use of the gate waits for that answer instead of sending a second toggle.
   */
  forget(passage: OpenedPassage): void {
    const entry = this.#opened.get(passage.group);
    if (entry?.inherited !== true) return;
    if (entry.use && this.#awaited(entry)) this.#leftOpen?.keep([{ passage: entry.passage, dimension: this.dimension, owed: false, use: entry.use }]);
    this.#opened.delete(passage.group);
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
        .map(({ passage, owed, use }) => ({ passage, dimension: this.dimension, owed, ...(use && { use }) })),
    );
  }

  /** Not awaited, and either nothing is owed or some loaded cell reads shut or holds another block: nothing of it is left to close. */
  #gone(entry: Tracked): boolean {
    if (this.#awaited(entry)) return false;
    return !entry.owed || entry.passage.cells.some((position) => {
      const block = this.world.blockAt(position.x, position.y, position.z);
      return block.kind === "loaded" && (activationGroupAt(block, position) !== entry.passage.group || !block.traits.open);
    });
  }

  /**
   * The one rule, for every reader: a use is awaited while the gate does not read what it asked and the server may still have it queued
   * (`useMayBeQueued`: fewer than `AGE_PACKET_TICKS` past its deadline's ticks, or the real-time backstop with no world age).
   */
  #awaited({ passage, use }: { readonly passage: OpenedPassage; readonly use?: PassageUse }): boolean {
    return use !== undefined && !this.#answered(passage, use.opens) && useMayBeQueued(use.due, monotonicNow());
  }

  /** The gate reads what a use asked: open for an opening, shut for a close. */
  #answered(passage: OpenedPassage, opens: boolean): boolean {
    return opens ? this.#someOpen(passage) : passage.cells.every((cell) => this.#reads(passage, cell, false));
  }

  /**
   * A use of the passage at `position` was sent and its answer is still waited for, by this run or one whose gate this run has not taken: nobody
   * sends a use of it meanwhile (the server toggles a door on every use, so a second one shuts what the first opened).
   */
  awaitsUse(position: BlockPosition): boolean {
    const own = [...this.#opened.values()];
    const handed = this.#leftOpen?.peek(this.dimension) ?? [];
    return [...own, ...handed].some((entry) => this.#required(entry.passage, [position]) && this.#awaited(entry));
  }

  /**
   * Settles the entries at `position`, this run's and the registry's, once nothing is awaited there: an answered use is forgotten, and an
   * entry is dropped when nothing is owed any more or every cell reads shut. Somebody toggling the gate later must not make one unanswered
   * again. A sender calls it right before a use of its own.
   */
  settle(position: BlockPosition): void {
    for (const [group, entry] of this.#opened) {
      const next = this.#settled(entry, position);
      if (!next) this.#opened.delete(group);
      else {
        entry.owed = next.owed;
        if (next.use) entry.use = next.use;
        else delete entry.use;
      }
    }
    this.#leftOpen?.update(this.dimension, (entry) => {
      const next = this.#settled(entry, position);
      return next && { passage: entry.passage, dimension: entry.dimension, ...next };
    });
  }

  /** What a settle at `position` leaves of an entry: null when it is dropped, else its owed flag and the use still unanswered (if any). */
  #settled(
    { passage, owed, use }: { readonly passage: OpenedPassage; readonly owed: boolean; readonly use?: PassageUse },
    position: BlockPosition,
  ): { owed: boolean; use?: PassageUse } | null {
    if (!this.#required(passage, [position]) || this.#awaited({ passage, use })) return { owed, ...(use && { use }) };
    const pending = use && !this.#answered(passage, use.opens) ? { use } : {};
    return !owed || passage.cells.every((cell) => this.#reads(passage, cell, false)) ? null : { owed, ...pending };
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

  /**
   * Called only after the activation was issued, including an acknowledgement arriving after cancellation. `due` is the deadline of the use
   * (`useDeadline`, read before the send; by default read now, for a use sent just now): the opening is owed a close and awaited until then.
   */
  remember(passage: OpenedPassage | null, due: ServerTickDeadline = useDeadline(this.readAge)): void {
    if (passage) this.#opened.set(passage.group, { passage, owed: true, use: { opens: true, due }, inherited: false });
  }

  /**
   * Read before a use at `position` is sent; the returned call notes it once it was issued: an opening the run now owes, or the close of one it
   * knows. The deadline is read here, before the send, so the use is waited for by its own server ticks; a use whose wait has ended is
   * waited for no more (`#awaited`), and the loaded block is the truth.
   */
  useAt(position: BlockPosition): () => void {
    const shut = this.closedAt(position);
    const open = shut ? null : openPassageAt(this.world, position);
    const due = useDeadline(this.readAge);
    return () => {
      this.remember(shut, due);
      const closing = open && this.#opened.get(open.group);
      if (closing) closing.use = { opens: false, due };
    };
  }

  #obstruction(passage: OpenedPassage, observed: NavigationObservation): string | null {
    if (observed.dimension !== this.dimension) return "The bot changed dimension.";
    for (const position of passage.cells) {
      const block = this.world.blockAt(position.x, position.y, position.z);
      if (block.kind === "unloaded") return "The doorway is no longer loaded.";
      if (activationGroupAt(block, position) !== passage.group) return GONE_OBSTRUCTION;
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
      (entry) => entry.owed && !this.#awaited(entry) && !entry.inherited && !this.#required(entry.passage, requiredCells),
    );
    return passages.some(({ passage }) => this.#occupies(passage, observed.position, 0.6, 1.8)) &&
      passages.every(({ passage }) => !this.#occupies(passage, center, 0.6, 1.8))
      ? cell
      : null;
  }

  /**
   * Drops what is settled: a use the gate answers is forgotten, an entry nothing is owed for is dropped, and one whose cells all read shut
   * is dropped too. A use still waited for is left alone (`awaitsUse` reads it from a stalled server's queue).
   */
  #refresh(observed: NavigationObservation): void {
    if (observed.dimension !== this.dimension) return;
    for (const [group, entry] of this.#opened) {
      if (this.#awaited(entry)) continue;
      const { passage, use } = entry;
      if (use && this.#answered(passage, use.opens)) delete entry.use;
      if (!entry.owed) {
        this.#opened.delete(group);
        continue;
      }
      if (passage.cells.every((cell) => this.#reads(passage, cell, false))) {
        this.#opened.delete(group);
        // An opening that never took is nobody's close.
        if (entry.inherited && use?.opens !== true) this.#inheritedClosed += 1;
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
        (entry) =>
          entry.owed &&
          !this.#awaited(entry) &&
          !this.#required(entry.passage, requiredCells) &&
          this.#obstruction(entry.passage, observed) === null,
      )?.passage ?? null
    );
  }

  pending(observed: NavigationObservation): readonly UnrestoredPassage[] {
    this.#refresh(observed);
    return [...this.#opened.values()].filter((entry) => entry.owed && !entry.inherited).map(({ passage, use }) => {
      const observation =
        use?.opens === false && this.#awaited({ passage, use })
          ? "Closing was issued but has not been confirmed."
          : use?.opens === true && (this.#awaited({ passage, use }) || !this.#answered(passage, true))
          ? "Opening was issued but has not been confirmed."
          : (this.#obstruction(passage, observed) ?? "The doorway has not been confirmed closed.");
      return {
        position: passage.position,
        observation,
        ...(observation === GONE_OBSTRUCTION && { gone: true as const }),
      };
    });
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
