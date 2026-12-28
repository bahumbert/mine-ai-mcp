// One claimed part of the village wall and the actions its building sends (collaboration S5, spec D6 and D9): the job, the
// walk to the part and each build_structure call.
import type { ActOutcome } from "../body.ts";
import { errorCode, type ForegroundTool, type ItemCount } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { BuiltCell } from "../village/notes.ts";
import { type Column, columnKey, type EdgeSide, shapeOf, step } from "../village/wall-line.ts";
import type { WallMemo } from "../village/wall-memo.ts";
import type { WallContext, WallSite } from "../village/wall-site.ts";
import { walkKeepInput } from "../walk-keep.ts";
import { BUILD_REACH } from "../../../src/navigation/index.ts";
import { sendPart } from "./house-parts.ts";
import { GO_TO_RANGE } from "./positions.ts";
import { leftReasons, onlyRefused } from "./structure-audit.ts";

/** A gate or a stretch of the line a `wall` step may name: its columns, and the blocks it still takes (0: none to place). */
export interface Part {
  readonly id: string;
  readonly gate: boolean;
  readonly side: EdgeSide;
  readonly columns: readonly Column[];
  readonly needs: number;
  /** A cut gate (spec D9): the noted cells of the old wall it digs, the fence gate goes in the lowest of them. */
  readonly cut?: readonly BuiltCell[];
  /** An old stretch to take down (spec D9): its noted cells, dug and not replaced. */
  readonly takeDown?: readonly BuiltCell[];
}

/** One claimed part and what building it takes. */
export interface PartJob {
  readonly context: SkillContext;
  readonly read: WallContext;
  readonly site: WallSite;
  readonly memo: WallMemo;
  readonly part: Part;
  /** The full block (a stretch) or fence gate (a gate) to place. */
  readonly material: string;
  /** Why the part may not be closed now, asked before the first block goes in; null when it may. */
  readonly closingRefusal: () => Promise<string | null>;
  /** Keeps the cells the step placed as the bot's own. */
  readonly note: (cells: readonly BuiltCell[]) => void;
  /** Keeps the cells blocks were sent to that the last read could not see, to be read later. */
  readonly unseen: (cells: readonly BuiltCell[]) => void;
  /** Drops the cells dug out of the wall from the note. */
  readonly forget: (cells: readonly BuiltCell[]) => void;
  /** The note's cells as they are now: `site.built` is the list the step started with. */
  readonly built: () => readonly BuiltCell[];
  /** What the answer says to send next, read after the work (`not`: a part it sets aside); none once nothing is left. */
  readonly next: (not?: string) => Promise<string | undefined>;
}

/** What `build_structure` left unbuilt, in its own words; `repeats`: the same call would be refused again. */
export interface BuildSaid {
  readonly reasons: string[];
  repeats: boolean;
}

/** True when the step ends with this action: stopped, or the action cancelled under it (a death). */
const ended = (context: SkillContext, outcome: ActOutcome): boolean => context.signal.aborted || outcome.status === "cancelled";

/** Sends one action of the build; true when the step ends here. */
export async function send(context: SkillContext, tool: ForegroundTool, input: Record<string, unknown>, why: string): Promise<boolean> {
  return ended(context, await context.body.act(tool, input, why, { signal: context.signal }));
}

/**
 * Sends one `build_structure` call of the wall, its routes spending none of the `reserve` the part still takes (see
 * {@link sendPart}), and keeps what it left unbuilt in `said`; true when the step ends here.
 */
export async function build(context: SkillContext, input: Record<string, unknown>, reserve: readonly ItemCount[], why: string, said: BuildSaid): Promise<boolean> {
  const outcome = await sendPart(context, { ...input, village_wall: true }, reserve, why);
  if (outcome.status !== "succeeded") {
    const left = leftReasons(outcome.result);
    said.reasons.push(...(left.length > 0 ? left : [outcome.error ?? `build_structure ${outcome.status}`]));
    said.repeats ||= onlyRefused(outcome.result) > 0 || errorCode(outcome.error ?? null) === "BUILD_PROTECTED_REGION";
  }
  return ended(context, outcome);
}

/** The column next to `middle` on the land and off the line, else `middle` itself. */
function insideOf(site: WallSite, middle: Column): Column {
  const line = new Set(site.line.map(columnKey));
  const land = shapeOf(site.land).landKeys;
  const beside = ([[0, 1], [0, -1], [1, 0], [-1, 0]] as const).map((delta) => step(middle, delta));
  return beside.find((column) => land.has(columnKey(column)) && !line.has(columnKey(column))) ?? middle;
}

/**
 * Walks to the floor just inside the part's middle unless a column of it is already in reach, placing none of the blocks
 * the part takes on the way; `build_structure` walks on from there. True when the step ends here.
 */
export async function walkToPart(job: PartJob): Promise<boolean> {
  const { context, site, part, material } = job;
  const { position } = await context.runtime.status();
  if (part.columns.some((column) => Math.hypot(column.x + 0.5 - position.x, column.z + 0.5 - position.z) <= BUILD_REACH)) return false;
  const target = insideOf(site, part.columns[Math.floor(part.columns.length / 2)]!);
  const keep = walkKeepInput({ items: [], reserve: part.needs > 0 ? [{ item: material, count: part.needs }] : [], scaffold: [] });
  return send(context, "navigate", { x: target.x, z: target.z, near_y: Math.floor(position.y), open_floor: true, range: GO_TO_RANGE, ...keep }, `Walk to the wall at ${part.id}.`);
}
