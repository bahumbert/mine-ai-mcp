/** What a `navigate` request's `keep_items` (blocks kept by name) and `reserve_items` (blocks kept by count) change in the route's scaffold, and the one drop its `accept_fall_damage` consents to. */
import type { Bot } from "mineflayer";
import type { DropConsent, HurtingDropOption } from "../../navigation/index.js";
import { fallbackScaffoldItem, logScaffoldItem, preferredScaffoldItem } from "../../navigation/mineflayer/movement-policy.js";
import type { NavigateRequest } from "./contract.js";

// The movements never place a kept block and place a reserved one only above its count; the fallback scaffold follows
// both, so it neither bridges with what is kept nor hides that the policy list offers nothing.

/** One consent per navigate call (by its lifetime), so every leg, retry and reflex resume of the call shares its `spent`. */
const consentByCall = new WeakMap<AbortSignal, DropConsent>();

/**
 * The drop options of one route of a leg: a held walk always looks for its drop (`hurtingDrop`), and the call may take one
 * capped drop when the request named its damage. The costly last resort (`hurtingDropRetry`) keeps the scaffold rules.
 */
export function dropOptions(
  bot: Bot,
  request: NavigateRequest,
  lifetime: AbortSignal,
  scaffoldFallback: boolean,
  logsStepFollows: boolean,
): { readonly hurtingDrop: HurtingDropOption; readonly hurtingDropRetry?: ({ held }: { readonly held: boolean }) => boolean } {
  const consent = request.acceptFallDamage === undefined ? undefined : consentOf(request.acceptFallDamage, lifetime);
  return {
    hurtingDrop: consent ? { consent } : {},
    ...(!scaffoldFallback && request.scaffold
      && { hurtingDropRetry: ({ held }: { readonly held: boolean }) => scaffoldFallbackFor(bot, request) === null && !(logsStepFollows && held && logsStepFor(bot, request) !== null) }),
  };
}

/**
 * The call's consented drop or jump as evidence, once it landed or took off: a later leg or a resumed attempt reports it
 * too, though the run that made it may have been aborted by a reflex. Nothing when the call took none.
 */
export function consentedDropOf(lifetime: AbortSignal): { hurtingDrops?: { blocks: number; damage: number }[]; tookRisk?: true } {
  const consent = consentByCall.get(lifetime);
  return { ...(consent?.taken && { hurtingDrops: [{ ...consent.taken }] }), ...(consent?.tookRisk && { tookRisk: true as const }) };
}

function consentOf(damage: number, lifetime: AbortSignal): DropConsent {
  const known = consentByCall.get(lifetime);
  if (known) return known;
  const consent: DropConsent = { damage, spent: false };
  consentByCall.set(lifetime, consent);
  return consent;
}

/** The movement options that keep the request's `keep_items` and `reserve_items` off the route's scaffold; nothing for what it names none of. */
export function keptScaffoldOption(request: NavigateRequest): {
  readonly protectedScaffoldNames?: readonly string[];
  readonly reservedScaffoldCounts?: ReadonlyMap<string, number>;
} {
  return {
    ...(request.keepItems.length > 0 && { protectedScaffoldNames: request.keepItems }),
    ...(request.reserveItems.size > 0 && { reservedScaffoldCounts: request.reserveItems }),
  };
}

/**
 * The carried block a route with no path may be planned again with: none unless the request allows scaffold and no
 * block of the policy's list is left to place (the kept ones set aside, the reserved ones down to their count); then the
 * common block carried the most of, the same ones set aside too.
 */
export function scaffoldFallbackFor(bot: Bot, request: NavigateRequest) {
  if (!request.scaffold) return null;
  const kept = new Set(request.keepItems);
  return preferredScaffoldItem(bot, kept, request.reserveItems) === null ? fallbackScaffoldItem(bot, kept, request.reserveItems) : null;
}

/**
 * The carried log a held walk steps on as its last step: none unless the request allows scaffold and neither a block of
 * the policy's list nor common stock is left to place (the same set aside); then the log carried the most of, or null.
 */
export function logsStepFor(bot: Bot, request: NavigateRequest) {
  if (!request.scaffold) return null;
  const kept = new Set(request.keepItems);
  if (preferredScaffoldItem(bot, kept, request.reserveItems) !== null || fallbackScaffoldItem(bot, kept, request.reserveItems) !== null) return null;
  return logScaffoldItem(bot, kept, request.reserveItems);
}
