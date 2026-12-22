// The gate watch: at a step's end the bot shuts an open gate of a pen it stands next to, from outside (plan 2026-12-21-ranching-r3-fixes-a2 Task a2-2), and, standing in a pen of its own with no food of its animals in hand, shuts it from there or walks out for it (plan 2026-12-22-level6-d-fixes-brain Tasks B3b, B14).
import { GATE_REACH } from "#src/actions/use-gate/contract.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { penKey, type KnownPen } from "../memory.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { endsInPen, shutGates, shutGatesInPlace } from "../skills/pen-gates.ts";
import { cellText, penWords, planOf } from "../skills/pen-note.ts";

/** A gate is read from this far (in three dimensions, to the middle of the gate cell at its floor): the use's reach plus 2 blocks for the bot's own step. */
const WATCH_RANGE = GATE_REACH + 2;

/**
 * What the watch did: "walked" when it walked to a gate (the bot moved, also when a stop came after the walk), "stopped" when a stop came before any
 * walk, else "done". The runner reads the bot's place again after "walked" only: the reading is the step's end.
 */
export type WatchEnd = "done" | "stopped" | "walked";

/** What one pen's check leaves to the loop: "next", or "stop" when a stop came after a walk. */
type PenOutcome = "next" | "stop";

/** Set once a walk to a gate starts (before it, so a throw after the walk still reads "walked"). */
type WalkTrace = { walked: boolean };

/** The pens of its dimension that the bot stands in, in any state. */
function pensAround(pens: readonly KnownPen[], after: BotSnapshot): readonly KnownPen[] {
  return pens.filter((pen) => sameDimension(pen.dimension, after.dimension) && endsInPen(pen, after.position));
}

/** Distance from the feet to the middle of the pen's first gate cell, at the gate's floor. */
function gateDistance(pen: KnownPen, at: Position): number {
  return Math.hypot(pen.gate.x + 0.5 - at.x, pen.gate.y - at.y, pen.gate.z + 0.5 - at.z);
}

/** The kinds a pen's note puts in it: the kind it keeps and those its census counts. */
function kindsIn(pen: KnownPen): readonly string[] {
  const counted = (pen.census?.animals ?? []).filter((kind) => kind.adults + kind.young > 0).map((kind) => kind.name);
  return pen.animal === undefined ? counted : [pen.animal, ...counted];
}

/**
 * The item in the bot's hands that an animal of these pens follows (`view_block_drops` `tempts`), or null. With no kind in the pens'
 * notes, the animals in sight count. A kind the runtime does not answer for counts as following what is held.
 */
async function luringItem(context: SkillContext, pens: readonly KnownPen[], after: BotSnapshot): Promise<string | null> {
  const held = after.held ?? [];
  if (held.length === 0) return null;
  const noted = pens.flatMap(kindsIn);
  const kinds = [...new Set(noted.length > 0 ? noted : after.mobs.filter((mob) => mob.kind === "animal").map((mob) => mob.name))];
  if (kinds.length === 0) return null;
  const read = await context.runtime.mobWhereabouts(kinds);
  return held.find((item) => kinds.some((kind) => {
    const tempts = read[kind]?.tempts;
    return tempts === undefined || (tempts?.includes(item) ?? false);
  })) ?? null;
}

/**
 * Remembers a failed round's refused gates (not tried again while they read open) and forgets its retry gates (tried again at the next step's end).
 * A gate the round did not use keeps what it had.
 */
function markFailed(failed: Set<string>, refused: readonly Position[], retry: readonly Position[]): void {
  for (const gate of refused) failed.add(cellText(gate));
  for (const gate of retry) failed.delete(cellText(gate));
}

/** The bot's signal is aborted or its body is stopped. */
function stopped(context: SkillContext): boolean {
  return context.signal.aborted || context.runtime.bodyStopped() !== null;
}

/** The step-end watch of the pens' gates. Per pen (`penKey`), it keeps the gate cells (`cellText`) whose shut failed and that have not read shut since. */
export class PenGateWatch {
  private readonly failed = new Map<string, Set<string>>();
  /**
   * The pens the bot stood in at an end, until their gates are known shut: a check within reach reads none open and all loaded, or a shut lands
   * (`shutPen`). A stop, a failed shut or a failed read keeps the pen, and the next end away from it names its open gate once ({@link leftOpen}).
   */
  private readonly left = new Set<string>();
  /** The pens whose in-place shut failed at the end before, while the bot stood in them: a second failure there walks out ({@link shutAround}). */
  private readonly inPlaceFailed = new Set<string>();

  /**
   * Notes the pens the bot stands in at a reading (every status a step reads, so a step cut inside its pen is noted too): the step may have left
   * their gate open, and the next end away from them names it ({@link leftOpen}). Never throws: a pen the plan refuses (`[PEN_SIZE]`) is skipped
   * here, and {@link shut} logs it.
   */
  note(pens: readonly KnownPen[], snapshot: BotSnapshot): void {
    for (const pen of pens) {
      try {
        if (pensAround([pen], snapshot).length > 0) this.left.add(penKey(pen));
      } catch {
        // A pen the plan refuses: skipped; `shut` logs it.
      }
    }
  }

  /**
   * Shuts the open gates of each ready pen that the bot stands within the watch range of. A bot inside a pen does only that pen's
   * check ({@link shutAround}). A pen out of range, of another dimension or not ready forgets its failed shuts. A runtime error is
   * logged once and does not throw.
   */
  async shut(context: SkillContext, pens: readonly KnownPen[], after: BotSnapshot, log: (line: string) => void): Promise<WatchEnd> {
    const trace: WalkTrace = { walked: false };
    const finish = (stop: boolean): WatchEnd => (trace.walked ? "walked" : stop ? "stopped" : "done");
    try {
      this.note(pens, after);
      const around = pensAround(pens, after);
      if (around.length > 0) return finish((await this.shutAround(context, around, after, log, trace)) === "stop");
      this.inPlaceFailed.clear();
      for (const pen of pens) {
        if (stopped(context)) return finish(true);
        if ((await this.shutPen(context, pen, after, log, trace)) === "stop") return finish(true);
      }
      return finish(false);
    } catch (error) {
      if (stopped(context)) return finish(true);
      log(`could not check the gates of your pen: ${error instanceof Error ? error.message : String(error)}`);
      return finish(false);
    }
  }

  /**
   * A step that ended inside a ready pen of its own, whatever the step: with an item in hand that its animals follow, nothing is done
   * and a line says so. Else an open gate is shut from where the bot stands ({@link shutGatesInPlace}) and the bot stays; with a gate out
   * of reach, or the bot in its doorway, it walks out and shuts them ({@link shutGates}). With no gate reading open nothing is called:
   * the bot stays. A later walk out opens the gate it passes: the navigator shuts it when it can, the watch only when that step ends
   * within {@link WATCH_RANGE} of it. A shut that failed in place is remembered for the next end inside, and a second failure there walks
   * out: a bot inside has nothing else that shuts the gate. An end that does not fail in place forgets it.
   */
  private async shutAround(context: SkillContext, around: readonly KnownPen[], after: BotSnapshot, log: (line: string) => void, trace: WalkTrace): Promise<PenOutcome> {
    const ready = around.filter((pen) => pen.state === "ready");
    const pen = ready[0];
    if (pen === undefined) return "next";
    if (stopped(context)) return "stop";
    const key = penKey(pen);
    const repeated = this.inPlaceFailed.delete(key);
    const at = cellText(pen.gate);
    const lure = await luringItem(context, ready, after);
    if (lure !== null) {
      log(`stayed in your pen at ${at} with ${lure} in hand: its gates are left as they are`);
      return "next";
    }
    if (stopped(context)) return "stop";
    const cells = await context.runtime.cellsAt(planOf(pen).gates);
    if (!cells.some((cell) => cell?.open === true)) return "next";
    let result = await shutGatesInPlace(context, pen, cells);
    if (result === null || (repeated && result.kind === "failed")) {
      if (stopped(context)) return "stop";
      trace.walked = true;
      result = await shutGates(context, pen);
    } else if (result.kind === "failed") {
      this.inPlaceFailed.add(key);
    }
    if (result.kind === "shut") {
      this.failed.delete(key);
      log(result.stillInside === undefined ? `shut a gate of your pen at ${at} after the step` : `could not walk out of your pen at ${at} after the step: ${result.stillInside}`);
    } else if (result.kind === "failed" && !stopped(context)) {
      log(`could not shut a gate of your pen at ${at} after the step: ${result.text}`);
    }
    return result.kind === "stopped" || stopped(context) ? "stop" : "next";
  }

  /** Checks one pen: out of range or not ready forgets its failed shuts; in range, the open gates not yet failed are shut. */
  private async shutPen(context: SkillContext, pen: KnownPen, after: BotSnapshot, log: (line: string) => void, trace: WalkTrace): Promise<PenOutcome> {
    const key = penKey(pen);
    const checked = pen.state === "ready" && sameDimension(pen.dimension, after.dimension) && gateDistance(pen, after.position) <= WATCH_RANGE;
    if (!checked) {
      this.failed.delete(key);
      return "next";
    }
    const gates = planOf(pen).gates;
    const cells = await context.runtime.cellsAt(gates);
    const failed = this.failed.get(key) ?? new Set<string>();
    gates.forEach((gate, index) => {
      if (cells[index]?.open === false) failed.delete(cellText(gate));
    });
    const open = gates.filter((_, index) => cells[index]?.open === true);
    // The pen is no longer left open for a clause only once its gates are known shut: none reads open and every one reads loaded (a stop, a failed read or a failed shut keeps it).
    if (open.length === 0 && gates.every((_, index) => cells[index]?.loaded === true)) this.left.delete(key);
    // A gate whose shut failed is not tried again while it reads open. A pen with a gate not yet tried is shut by `shutGates`, which goes through each open gate.
    if (open.length === 0 || open.every((gate) => failed.has(cellText(gate)))) {
      this.keep(key, failed);
      return "next";
    }
    trace.walked = true;
    const result = await shutGates(context, pen);
    // A shut that landed is logged even when a stop came with it; a failure after a stop is not (the stop is the answer).
    if (result.kind === "shut") {
      this.failed.delete(key);
      this.left.delete(key);
      log(`shut a gate of your pen at ${cellText(pen.gate)} after the step`);
    } else {
      if (result.kind === "failed" && !stopped(context)) {
        markFailed(failed, result.refused, result.retry);
        log(`could not shut a gate of your pen at ${cellText(pen.gate)} after the step: ${result.text}`);
      }
      this.keep(key, failed);
    }
    // "unread": not claimed shut and not logged; the next step's end reads it again.
    return result.kind === "stopped" || stopped(context) ? "stop" : "next";
  }

  /**
   * The gates a step left open inside its pen, named at this end away from it (plan 2026-12-22-level6-leftovers-brain Task 3): each ready pen the
   * bot stood in, of this dimension, beyond {@link WATCH_RANGE} of its gate and outside it now, has its gate cells read. Once every gate of it reads loaded, the pen is forgotten and
   * each open gate is named once, as a line the model reads (`go_to` it and it is shut); a pen with a gate not loaded, or not ready, keeps its place for the next end.
   * Never walks. A stop answers null and keeps every pen; a runtime error is logged and answers null.
   */
  async leftOpen(context: SkillContext, pens: readonly KnownPen[], after: BotSnapshot, log: (line: string) => void): Promise<string | null> {
    const named: string[] = [];
    const read: string[] = [];
    try {
      for (const pen of pens) {
        const key = penKey(pen);
        if (!this.left.has(key) || pen.state !== "ready" || !sameDimension(pen.dimension, after.dimension) || endsInPen(pen, after.position)) continue;
        // Within reach at this end, `shut` checked the gate itself (a failed shut is only logged there): the clause waits for an end beyond reach.
        if (gateDistance(pen, after.position) <= WATCH_RANGE) continue;
        if (stopped(context)) return null;
        const gates = planOf(pen).gates;
        const cells = await context.runtime.cellsAt(gates);
        if (stopped(context)) return null;
        if (gates.some((_, index) => cells[index]?.loaded !== true)) continue;
        read.push(key);
        for (const gate of gates.filter((_, index) => cells[index]?.open === true)) {
          named.push(`the gate of ${penWords(pen)} at ${cellText(gate)} was left open: go_to it and it is shut`);
        }
      }
      for (const key of read) this.left.delete(key);
      return named.length > 0 ? named.join("; ") : null;
    } catch (error) {
      if (stopped(context)) return null;
      log(`could not check the gates left open: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Keeps a pen's failed gates, or forgets the pen when none is left. */
  private keep(key: string, failed: Set<string>): void {
    if (failed.size === 0) this.failed.delete(key);
    else this.failed.set(key, failed);
  }
}
