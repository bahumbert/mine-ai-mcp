// The home's detail in the places list (plan 2026-12-11-l5-home-record Task 4): its temporary parts, its bed and its chests, read inside its box.
import { swappableRoles } from "../building/house-swap.ts";
import { templateOfHouse } from "../building/templates.ts";
import { heldKinds } from "../inventory-room.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { BotSnapshot, KnownContainer, Position } from "../runtime-client.ts";

/** Whether a position lies inside the home's box, its edges included. */
export function insideHome(home: Pick<HomeRecord, "min" | "max">, at: Position): boolean {
  return at.x >= home.min.x && at.x <= home.max.x && at.y >= home.min.y && at.y <= home.max.y && at.z >= home.min.z && at.z <= home.max.z;
}

/** The temporary parts with their blocks, in build order (`temporary: wall cobblestone, window open`); null when none. */
function temporaryClause(home: HomeRecord): string | null {
  const { house } = home;
  // Only what `improve_house` can swap now is told (`swappableRoles`).
  const template = templateOfHouse(house);
  const parts = swappableRoles(house).map((role) => {
    const block = house.materials[role] ?? template?.palette[role];
    return `${role} ${block === "air" ? "open" : block}`;
  });
  return parts.length === 0 ? null : `temporary: ${parts.join(", ")}`;
}

/** Whether the bot's respawn point is a bed inside the home's box. */
function bedClause(home: HomeRecord, respawn: BotSnapshot["respawn"]): string {
  const bedHere = respawn?.kind === "bed" && insideHome(home, respawn.position);
  return bedHere ? "your bed there is your respawn point" : "no bed there is known as your respawn point";
}

/**
 * The chests inside the home's box: how many, whether one can take items (a free slot, or never opened: its room is unknown),
 * the kinds they hold a full stack of (`held`, summed over them; none when no inside chest was opened), and the exact count
 * of each kind they hold (`stored`).
 */
export function homeChestRoom(home: HomeRecord, chests: readonly KnownContainer[]): { readonly room: boolean; readonly chests: number; readonly held: ReadonlySet<string>; readonly stored: ReadonlyMap<string, number> } {
  const inside = chests.filter((chest) => insideHome(home, chest));
  const stored = new Map<string, number>();
  for (const { item, count } of inside.flatMap((chest) => chest.items ?? [])) stored.set(item, (stored.get(item) ?? 0) + count);
  return { room: inside.some((chest) => chest.slotCount === null || chest.usedSlots < chest.slotCount), chests: inside.length, held: heldKinds(inside), stored };
}

/** Most kinds a chest clause names; the others are only counted. */
const MOST_KINDS_NAMED = 4;

/** The kinds the chests hold, summed over the chests, most plentiful first (equal counts by name): `320 cobblestone, 64 oak_log, 2 more kinds`; null when none is known. */
function contentsClause(chests: readonly KnownContainer[]): string | null {
  const totals = new Map<string, number>();
  for (const { item, count } of chests.flatMap((chest) => chest.items ?? [])) totals.set(item, (totals.get(item) ?? 0) + count);
  if (totals.size === 0) return null;
  const kinds = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const named = kinds.slice(0, MOST_KINDS_NAMED).map(([item, count]) => `${count} ${item}`);
  return kinds.length > MOST_KINDS_NAMED ? [...named, `${kinds.length - MOST_KINDS_NAMED} more kinds`].join(", ") : named.join(", ");
}

/** The chests inside the home's box: how many, the slots used of the slots known, any never opened, and what they hold. */
function chestClause(home: HomeRecord, chests: readonly KnownContainer[]): string {
  const inside = chests.filter((chest) => insideHome(home, chest));
  if (inside.length === 0) return "no chest there";
  const opened = inside.filter((chest) => chest.slotCount !== null);
  const used = inside.reduce((sum, chest) => sum + chest.usedSlots, 0);
  const never = inside.length - opened.length;
  const summary = never === 0
    ? `${used} of ${opened.reduce((sum, chest) => sum + (chest.slotCount ?? 0), 0)} slots used`
    : `${used} slots used, ${never} never opened`;
  const contents = contentsClause(inside);
  return `chests there: ${inside.length} (${summary}${contents === null ? "" : `: ${contents}`})`;
}

/**
 * The home's place detail: its door and facing, then its temporary parts, its bed and its chests. A part the bot has
 * not read yet is left out: `respawn` undefined, `chests` null.
 */
export function homeDetail(home: HomeRecord, respawn: BotSnapshot["respawn"] | undefined, chests: readonly KnownContainer[] | null): string {
  const { x, y, z } = home.door;
  const parts = [`door ${x} ${y} ${z} facing ${home.facing}`];
  const temporary = temporaryClause(home);
  if (temporary !== null) parts.push(temporary);
  if (respawn !== undefined) parts.push(bedClause(home, respawn));
  if (chests !== null) parts.push(chestClause(home, chests));
  return parts.join("; ");
}

/**
 * What a small home (a starter) still lacks, as the home's place says it: `; no door yet`, then `; no sign yet` (`, a sign
 * carried` when the bag holds one); `""` for a home that is not a starter or has its sign up.
 */
export function smallHomeClause(house: HomeRecord["house"], signCarried: boolean): string {
  if (house.starter !== true) return "";
  if (house.hung !== true) return "; no door yet";
  if (house.claim === undefined) return signCarried ? "; no sign yet, a sign carried" : "; no sign yet";
  return "";
}

/**
 * The home record as a place the models read: its door and facing, then its temporary parts, bed and chests once a goal
 * call has read them (`read`, null before: the door alone), then its small-home clause. A house of its own, and the home.
 */
export function homePlaceView(home: HomeRecord, read: { readonly respawn: BotSnapshot["respawn"]; readonly chests: readonly KnownContainer[] | null } | null, signCarried: boolean): KnownPlace {
  const { x, y, z } = home.door;
  const detail = (read === null ? `door ${x} ${y} ${z} facing ${home.facing}` : homeDetail(home, read.respawn, read.chests)) + smallHomeClause(home.house, signCarried);
  return { name: `your home: ${home.name}`, detail, own: true, home: true, house: { ...home.house, dimension: home.dimension } };
}
