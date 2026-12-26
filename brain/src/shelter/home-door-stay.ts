// The stay in a small home whose door is hung (plan 2026-12-25-vg1-homes T1a): she walks in and waits behind the door, and
// each look reads the walls and the door; nothing is placed or dug. The shut-in's own steps (the doorway shut again, the
// end by day) are handed in by `home-shelter.ts`, which imports this file: no import circle.
import type { Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { cellOf } from "./flow-basics.ts";
import { breachWords, doorGone, doorShut, hasDoor, homeOccupant, readHome } from "./home-shut.ts";
import { breachSteps, failed, inRoom, plainStep, resumed, type ShutContext, walkTo } from "./home-doorway.ts";
import type { HomeLayout, HomeNight, HomeStayOptions } from "./home-shelter.ts";
import type { ShelterAct } from "./resume.ts";

/** One stay behind a hung door: what its steps share, and the two steps of the shut-in it calls back into. */
export interface DoorStay {
  readonly context: ShutContext;
  readonly act: ShelterAct;
  readonly layout: HomeLayout;
  readonly night: HomeNight;
  readonly exit: { byDay: boolean };
  readonly onDoorGone: HomeStayOptions["onDoorGone"];
  /** The shut-in again from the start: she was moved out, or her door is gone. */
  readonly shutAgain: () => Promise<SkillResult>;
  /** The end of the stay by day or by the shelter time, when she is inside: the doorway dug open, or left as it is. */
  readonly leave: () => Promise<SkillResult>;
}

/** Walks her in and looks: null when she may wait there. She is not walked in on an occupant. */
export async function walkBehindDoor(stay: DoorStay): Promise<SkillResult | null> {
  const { context, act, layout } = stay;
  return await occupantBehindDoor(stay)
    ?? await walkTo(context, act, layout.inner, "could not walk into my small home")
    ?? await watchBehindDoor(stay);
}

/** The failure when someone is in her home: the door is left as it is; null when none is. */
async function occupantBehindDoor({ context, layout }: DoorStay): Promise<SkillResult | null> {
  const occupant = homeOccupant(layout, await context.runtime.status());
  return occupant === null ? null : failed(`${occupant} is in my small home; ${plainStep(context)}`);
}

/** One look during the stay: what ends it, or null while she is in and a read says the door is shut. */
export async function watchBehindDoor(stay: DoorStay): Promise<SkillResult | null> {
  const { context, layout, night } = stay;
  const occupied = await occupantBehindDoor(stay);
  if (occupied !== null) return occupied;
  if (!await inRoom(context, layout)) return resumed(context, night.causes, "moved out", () => walkBehindDoor(stay));
  return readBehindDoor(stay, () => resumed(context, night.causes, "my door was gone", stay.shutAgain));
}

/** What a read of the walls and the door finds: the first cause that the home does not stay shut, else `shut`. */
type DoorLook = { readonly breach: Position } | "gone" | "unloaded" | "open" | "shut";

async function lookAtDoor({ context, layout }: DoorStay): Promise<DoorLook> {
  const home = await readHome(context.runtime, layout);
  if (home.breach !== null) return { breach: home.breach };
  if (doorGone(home)) return "gone";
  if (!hasDoor(home)) return "unloaded";
  return doorShut(home) ? "shut" : "open";
}

/** The read of the walls and the door: null when the door is shut, else what ends the stay (`gone`: there is no door now). */
async function readBehindDoor(stay: DoorStay, gone: () => Promise<SkillResult>): Promise<SkillResult | null> {
  const { context, layout } = stay;
  const look = await lookAtDoor(stay);
  if (look === "shut") return null;
  if (look === "gone") {
    stay.onDoorGone?.();
    return gone();
  }
  if (typeof look === "object") {
    const { why, next } = breachSteps(context, layout, look.breach);
    return failed(`${why}; ${next}`);
  }
  const at = cellOf(layout.doorway[0]);
  if (look === "unloaded") return failed(`my door at ${at} is not in a loaded chunk: I cannot tell that it is shut; ${plainStep(context)}`);
  return failed(`my door at ${at} stands open and I have no step that shuts a door; ${plainStep(context)}`);
}

/**
 * The end of a stay the day ends, inside: the night succeeded, so nothing is `failed` and no dig is named (plan
 * 2026-12-25-vg1-review-fixes RF1a). "Behind my shut door" only after a read that says so.
 */
async function endByDay(stay: DoorStay): Promise<SkillResult> {
  const look = await lookAtDoor(stay);
  if (look === "gone") {
    stay.onDoorGone?.();
    return stay.leave();
  }
  if (typeof look === "object") {
    const { open, fill } = breachWords(stay.layout, look.breach);
    return { status: "done", detail: `the day came; ${open}; ${fill}` };
  }
  const found = { shut: "I stayed behind my shut door", open: "my door stands open", unloaded: "I cannot tell whether my door is shut" }[look];
  return { status: "done", detail: `the day came; ${found}` };
}

/** The end of a stay by day or by the shelter time: "behind my shut door" only after a read that says so. */
export async function endBehindDoor(stay: DoorStay): Promise<SkillResult> {
  const { context, layout, exit, leave } = stay;
  if (!await inRoom(context, layout)) return leave();
  if (exit.byDay) return endByDay(stay);
  return await readBehindDoor(stay, leave) ?? { status: "done", detail: "the time in my small home ended; I am inside behind my shut door" };
}
