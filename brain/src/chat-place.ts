// chat-place.ts: where a chat request happens, written by the code from the reply's place (never by the model).
import { homeWhere } from "./home-where.ts";
import type { ChatInput, Place } from "./mind.ts";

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
