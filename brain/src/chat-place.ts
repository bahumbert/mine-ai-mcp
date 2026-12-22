// chat-place.ts: where a chat request happens, written by the code from the reply's place (never by the model), and when
// those words leave the work turn again (plan 2026-12-22-one-farm-per-order a2 Task a2-4).
import { homeWhere } from "./home-where.ts";
import type { ChatInput, Objective, Place } from "./mind.ts";
import type { SkillResult } from "./skills.ts";

/** The request of a chat answer that acts: with where it happens, the words the code wrote also kept apart. */
export function placedRequest(restated: string, place: Place | undefined, input: ChatInput): { readonly request: string; readonly placeClause?: string } {
  const request = withPlace(restated, place, input);
  return request === restated ? { request } : { request, placeClause: request.slice(restated.length) };
}

/** A step's result marked as having taken ground (a farm, a pen, a house), which the order's place was for. Part done or failed: as it is. */
export function tookGround(result: SkillResult): SkillResult {
  return result.status === "done" && result.partly !== true ? { ...result, built: true } : result;
}

/**
 * The order as the work turn says it: once a step of it has taken ground, without the place the code wrote after it.
 * Still asked "at x y z", the model made one farm more there (live 2026-12-22, one order, four farms).
 */
export function shownOrder({ text, placeClause }: Pick<Objective, "text" | "placeClause">, built: boolean | undefined): string {
  return built === true && placeClause !== undefined && text.endsWith(placeClause) ? text.slice(0, -placeClause.length) : text;
}

/**
 * A request with where it happens written by the code, not the model: where the speaker stands (or that she cannot see
 * them), where she stands, or her home. Any other place is the request's own words.
 */
export function withPlace(request: string, place: Place | undefined, input: ChatInput): string {
  const { x, y, z } = input.snapshot.position;
  if (place === "you") return `${request} (at ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}, where you stand)`;
  if (place === "home") return `${request} (${homeWhere(input.home, input.snapshot.dimension)})`;
  if (place !== "speaker") return request;
  const speaker = input.snapshot.players.find((player) => player.username.toLowerCase() === input.message.username.toLowerCase());
  const at = speaker?.position;
  if (at === undefined || at === null) return `${request} (where ${input.message.username} is; you cannot see them from here)`;
  return `${request} (at ${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}, where ${input.message.username} stands)`;
}
