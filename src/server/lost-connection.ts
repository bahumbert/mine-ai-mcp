// What a lost Minecraft connection says: its words, and whether the server refused the name for good.

export type FinalRefusal = "name_in_use" | "banned" | "not_whitelisted";

/** A lost connection: the words to show, and the refusal no retry can change (null when a retry may succeed). */
export interface ConnectionLoss {
  readonly reason: string;
  readonly final: FinalRefusal | null;
}

/** A failed connection that carries its loss, so the start and the host can say what happened. */
export class ConnectionFailed extends Error {
  readonly loss: ConnectionLoss;

  constructor(message: string, loss: ConnectionLoss) {
    super(message);
    this.name = "ConnectionFailed";
    this.loss = loss;
  }
}

// The translation keys the server sends (measured, `knowledge/facts/launcher-chat-commands.md` "Raw kick values"); the
// launcher's `FINAL_KICK_KEY` in `launcher/src/listener/supervisor.ts` holds the same two of them.
const DUPLICATE_LOGIN_KEY = "multiplayer.disconnect.duplicate_login";
const NOT_WHITELISTED_KEY = "multiplayer.disconnect.not_whitelisted";
const BANNED_KEY_PREFIX = "multiplayer.disconnect.banned";
const IP_BANNED_KEY = "multiplayer.disconnect.ip_banned";

/**
 * The refusal a kick names that no retry changes, or null for any other kick. A server that sends plain words (Paper's
 * whitelist text) gives null: no text is matched.
 */
export function finalRefusal(kick: unknown): FinalRefusal | null {
  const key = translationKey(kick);
  if (key === null) return null;
  if (key === DUPLICATE_LOGIN_KEY) return "name_in_use";
  if (key === NOT_WHITELISTED_KEY) return "not_whitelisted";
  if (key === IP_BANNED_KEY || key.startsWith(BANNED_KEY_PREFIX)) return "banned";
  return null;
}

/** The translation key of a kick: a JSON string of a component, a plain component, or an NBT compound holding one. */
function translationKey(kick: unknown): string | null {
  const component = typeof kick === "string" ? parseJson(kick) : kick;
  const fields = componentFields(component);
  const translate = fields?.translate;
  if (typeof translate === "string") return translate;
  if (isRecord(translate) && translate.type === "string" && typeof translate.value === "string") return translate.value;
  return null;
}

/** The fields of a component: an NBT compound's `value`, or the component itself. */
function componentFields(component: unknown): Record<string, unknown> | null {
  if (!isRecord(component)) return null;
  if (component.type === "compound" && isRecord(component.value)) return component.value;
  return component;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
