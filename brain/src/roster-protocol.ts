// The roster protocol between the launcher and a brain started with `--roster-stdin`: the launcher writes one command
// per line on the brain's stdin, and the brain answers one event per line on its stdout, prefixed so the launcher can
// tell it from the brain's own log lines. The launcher imports this file too, so it imports `zod` and nothing else.
import { z } from "zod";

export const ROSTER_EVENT_PREFIX = "@roster ";

const sequence = z.number().int().positive();
const name = z.string().min(1);

const addCommand = z.object({ cmd: z.literal("add"), seq: sequence, id: name, persona: name, url: name });
const removeCommand = z.object({ cmd: z.literal("remove"), seq: sequence, id: name });
const commandSchema = z.discriminatedUnion("cmd", [addCommand, removeCommand]);

const doneEvent = z.object({ event: z.enum(["added", "removed"]), seq: sequence, id: name });
const endedEvent = z.object({ event: z.enum(["add-failed", "stopped"]), seq: sequence, id: name, error: z.string() });
const eventSchema = z.union([doneEvent, endedEvent]);

/** What the launcher asks of the brain: a character to take in (its persona file and the host's MCP address), or one to take out. */
export type RosterCommand = z.infer<typeof commandSchema>;

/** What the brain answers: a character taken in or out, an add that failed, or a character that stopped playing by itself. `seq` is the command's. */
export type RosterEvent = z.infer<typeof eventSchema>;

/** One command as a line for the brain's stdin (no newline). */
export function rosterCommandLine(command: RosterCommand): string {
  return JSON.stringify(command);
}

/** One event as a line for the brain's stdout, with the prefix. */
export function rosterEventLine(event: RosterEvent): string {
  return ROSTER_EVENT_PREFIX + JSON.stringify(event);
}

/** The command a stdin line holds; null for a line that is not one (broken JSON, a wrong shape or a bad sequence number). */
export function parseRosterCommand(line: string): RosterCommand | null {
  return parseWith(commandSchema, line);
}

/** The event a stdout line holds; null for a line without the prefix or one that is not an event. */
export function parseRosterEvent(line: string): RosterEvent | null {
  if (!line.startsWith(ROSTER_EVENT_PREFIX)) return null;
  return parseWith(eventSchema, line.slice(ROSTER_EVENT_PREFIX.length));
}

function parseWith<T extends z.ZodType>(schema: T, text: string): z.infer<T> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}
