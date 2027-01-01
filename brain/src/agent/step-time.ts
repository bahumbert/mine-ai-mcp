// The time a finished step took, noted under each of its activities with the purpose it served.
import { targetItems, type Step } from "../actions.ts";
import { OWN_PURPOSE, type ActivitySpan } from "../activities.ts";
import { caringAnswer } from "../caring.ts";
import { prefersRanged } from "../caring-finders.ts";
import type { Persona } from "../persona.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { ENDS, type Work } from "./work.ts";

/** A step shorter than this is not worth a memory note (it still counts until the brain stops). */
const MIN_RECORDED_MS = 5_000;

/** What the time of a step is judged from: its spans, the state it began in, the bag it ended with and when it ended. */
interface StepEnd {
  readonly spans: readonly ActivitySpan[];
  readonly snapshot: BotSnapshot;
  readonly room: Pick<BotSnapshot, "inventory" | "foods"> | null;
  readonly endedAt: string;
  readonly foodReserve: Persona["foodReserve"];
}

/**
 * Notes the time of a finished step in `memory` and returns its spans, each with its purpose, and the work's purpose
 * (a house or farm step sets it).
 */
export async function noteStepTime(memory: AgentMemory, work: Work, step: Step, { spans, snapshot, room, endedAt, foodReserve }: StepEnd) {
  // A house or farm decides the purpose, except that a caring build stays caring (P4-10 D1).
  const endPurpose = ENDS.get(step.skill);
  if (endPurpose !== undefined && !(work.purpose === "caring" && step.skill === "build")) work.purpose = endPurpose;
  const { purpose } = work;
  // The chest fact is presence-only here (no craft read at the step's end): the need is named by its home box and the status's item.
  const homeRoom = memory.homeStoreRoom(snapshot);
  const chest = homeRoom !== null && snapshot.chestItem ? { item: snapshot.chestItem, homeChests: homeRoom.chests, craft: { status: "other" as const } } : null;
  const forCaring = room !== null && (step.skill === "craft_item" || step.skill === "get_items") && caringAnswer(snapshot, room, prefersRanged(snapshot), memory.hasOwnHome(), new Set(targetItems(step).map(({ item }) => item)), foodReserve, chest);
  const times = spans.map((span) => {
    const spanPurpose = OWN_PURPOSE.has(span.activity) ? span.activity : forCaring ? "caring" : purpose;
    return { ...span, ...(spanPurpose !== null && { purpose: spanPurpose }) };
  });
  for (const span of times) {
    memory.spent({ activity: span.activity, ...(span.purpose !== undefined && { purpose: span.purpose }), ended: endedAt, minutes: span.ms / 60_000 }, span.ms >= MIN_RECORDED_MS);
  }
  if (memory.activityNotesDue()) await memory.rotateActivityNotes();
  return { times, purpose };
}
