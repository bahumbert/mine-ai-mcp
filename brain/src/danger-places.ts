// Where this bot was hurt or died (plan 2026-12-28-fix-hide-danger-recover, spec D2): the bot's own deaths and hostile
// hurts, read as a warning beside a place's coordinates. The bot still chooses; a warning never expires (spec O4).
import { z } from "zod";
import { sameDimension } from "./bot-data-sql.ts";
import { monotonicNow } from "./monotonic-clock.ts";

/**
 * Horizontal reach in blocks within which a record speaks for a place: the death-place radius of death-places.ts. Not
 * imported from there: that module loads the death graph into every file that loads this one (a cycle in the budget
 * test); a test pins the two equal.
 */
export const DEATH_PLACE_RADIUS = 16;
/** The newest rows read of each kind, filtered before the limit. */
export const DANGER_ROW_LIMIT = 40;
/** The records are read again after this many milliseconds; a failed read keeps the list it had. */
export const DANGER_REFRESH_MS = 10_000;
/** Hostile groups a clause names at most. */
const CLAUSE_GROUPS = 2;
const MINUTE_MS = 60_000;

export interface DangerThreat {
  readonly name: string;
  readonly count: number;
}

export interface DangerPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Danger {
  /** The dimension of a death; null for a hurt, whose receipt names none: it matches any dimension. */
  readonly dimension: string | null;
  readonly position: DangerPosition;
  /** The record's observed time, ISO. */
  readonly at: string;
  readonly died: boolean;
  /**
   * Horizontal blocks within which the record speaks for a place: DEATH_PLACE_RADIUS for a death; for a hurt the larger of
   * that and the farthest attacker's distance, so a hurt from 30 blocks warns a place 25 blocks from its nearest attacker.
   */
  readonly reach: number;
  /** A death: the hostile groups of its place. A hurt: the attackers, by name. */
  readonly threats: readonly DangerThreat[];
}

type QueryRows = readonly (readonly (string | number | null)[])[];
/** `queryBotData`: one read-only SQL statement, as rows of cells in column order. */
export type DangerQuery = (sql: string) => Promise<QueryRows>;

const positionSchema = z.object({ x: z.number(), y: z.number(), z: z.number() });
const hostileSchema = z.object({ name: z.string().min(1), count: z.number().int().positive() });
const deathSchema = z.object({ dimension: z.string().min(1), position: positionSchema, context: z.unknown().optional() });
const deathPlaceSchema = z.object({ place: z.object({ hostiles: z.array(hostileSchema) }).optional() });
const contactSchema = z.object({ id: z.number(), name: z.string().min(1), position: positionSchema, distance: z.number() });
const hurtSchema = z.object({
  kind: z.literal("outcome"),
  source: z.literal("hostile_reflex"),
  evidence: z.object({
    decision: z.unknown().optional(),
    outcome: z.object({ healthBefore: z.number(), healthAfter: z.number(), threats: z.array(contactSchema) }),
  }),
});
const decisionSchema = z.object({
  selection: z.object({
    inputs: z.object({
      contacts: z.array(contactSchema),
      assessment: z.object({ contacts: z.array(z.object({ id: z.number(), damageSource: z.string() })) }),
    }),
  }),
});

type Contact = z.infer<typeof contactSchema>;

/** The contacts whose damage the assessment saw land (`damageSource` observed), with their place and name. */
function observedContacts(decision: z.infer<typeof decisionSchema>): Contact[] {
  const { contacts, assessment } = decision.selection.inputs;
  const observedIds = new Set(assessment.contacts.filter((contact) => contact.damageSource === "observed").map((contact) => contact.id));
  return contacts.filter((contact) => observedIds.has(contact.id));
}

function nearestFirst(contacts: readonly Contact[]): Contact | undefined {
  return contacts.reduce<Contact | undefined>((nearest, contact) => (nearest === undefined || contact.distance < nearest.distance ? contact : nearest), undefined);
}

/** Attackers by name, counted, in order of first appearance. */
function groupByName(names: readonly string[]): DangerThreat[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}

function deathDanger(at: string, payload: unknown): Danger | null {
  const death = deathSchema.safeParse(payload);
  if (!death.success) return null;
  const place = deathPlaceSchema.safeParse(death.data.context);
  const hostiles = place.success ? (place.data.place?.hostiles ?? []) : [];
  return {
    dimension: death.data.dimension,
    position: death.data.position,
    at,
    died: true,
    reach: DEATH_PLACE_RADIUS,
    threats: hostiles.map(({ name, count }) => ({ name, count })),
  };
}

function hurtDanger(at: string, payload: unknown): Danger | null {
  const hurt = hurtSchema.safeParse(payload);
  if (!hurt.success) return null;
  const { healthBefore, healthAfter, threats } = hurt.data.evidence.outcome;
  const decision = decisionSchema.safeParse(hurt.data.evidence.decision);
  const observed = decision.success ? observedContacts(decision.data) : [];
  if (observed.length === 0 && healthAfter >= healthBefore) return null;
  // The attackers are the observed contacts; without one, the nearest threat is the one that hurt.
  const attackers = observed.length > 0 ? observed : [nearestFirst(threats)].filter((contact): contact is Contact => contact !== undefined);
  const nearest = nearestFirst(attackers);
  if (nearest === undefined) return null;
  const farthest = Math.max(...attackers.map((contact) => contact.distance));
  return {
    dimension: null,
    position: nearest.position,
    at,
    died: false,
    reach: Math.max(DEATH_PLACE_RADIUS, farthest),
    threats: groupByName(attackers.map((contact) => contact.name)),
  };
}

/** The dangers the rows of `dangerQuery` read as, newest first; a row the parser cannot read is skipped. */
export function parseDangers(rows: QueryRows): Danger[] {
  const dangers = rows.flatMap(([type, at, payload]) => {
    if (typeof type !== "string" || typeof at !== "string" || typeof payload !== "string") return [];
    if (!Number.isFinite(Date.parse(at))) return [];
    let value: unknown;
    try {
      value = JSON.parse(payload);
    } catch {
      return [];
    }
    const danger = type === "player_death" ? deathDanger(at, value) : type === "survival_outcome" ? hurtDanger(at, value) : null;
    return danger ? [danger] : [];
  });
  return dangers.sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
}

const CONTACTS = "$.evidence.decision.selection.inputs.contacts";
const ASSESSED = "$.evidence.decision.selection.inputs.assessment.contacts";
const THREATS = "$.evidence.outcome.threats";

/**
 * The SQL of this bot's deaths and hurts: each kind's newest rows that pass its filter, the filter before the limit so
 * other rows never displace them. Each row is cut to the fields the parser reads (a hurt keeps its observed contacts and
 * its nearest threat), so 40 rows of each kind fit the 64 KB reply cap. The username's quotes are doubled.
 */
export function dangerQuery(username: string): string {
  const botId = username.replaceAll("'", "''");
  const hurtFilter = `json_extract(payload_json, '$.kind') = 'outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex'
    AND json_type(payload_json, '$.evidence.outcome.healthBefore') IN ('integer', 'real')
    AND json_type(payload_json, '$.evidence.outcome.healthAfter') IN ('integer', 'real')
    AND (json_extract(payload_json, '$.evidence.outcome.healthAfter') < json_extract(payload_json, '$.evidence.outcome.healthBefore')
      OR EXISTS (SELECT 1 FROM json_each(payload_json, '${ASSESSED}') AS contact
        WHERE json_extract(contact.value, '$.damageSource') = 'observed'))`;
  const observedIds = `SELECT json_extract(assessed.value, '$.id') FROM json_each(payload_json, '${ASSESSED}') AS assessed
    WHERE json_extract(assessed.value, '$.damageSource') = 'observed'`;
  const observedContacts = `json((SELECT json_group_array(json_object('id', json_extract(contact.value, '$.id'),
    'name', json_extract(contact.value, '$.name'), 'position', json(json_extract(contact.value, '$.position')),
    'distance', json_extract(contact.value, '$.distance')))
    FROM json_each(payload_json, '${CONTACTS}') AS contact WHERE json_extract(contact.value, '$.id') IN (${observedIds})))`;
  const observedAssessed = `json((SELECT json_group_array(json_object('id', json_extract(assessed.value, '$.id'), 'damageSource', 'observed'))
    FROM json_each(payload_json, '${ASSESSED}') AS assessed WHERE json_extract(assessed.value, '$.damageSource') = 'observed'))`;
  const nearestThreat = `json((SELECT json_group_array(json_object('id', json_extract(threat.value, '$.id'),
    'name', json_extract(threat.value, '$.name'), 'position', json(json_extract(threat.value, '$.position')),
    'distance', json_extract(threat.value, '$.distance')))
    FROM (SELECT value FROM json_each(payload_json, '${THREATS}') ORDER BY json_extract(value, '$.distance') LIMIT 1) AS threat))`;
  const hurtProjection = `json_object('kind', 'outcome', 'source', 'hostile_reflex', 'evidence', json_object(
    'decision', json_object('selection', json_object('inputs', json_object('contacts', ${observedContacts},
      'assessment', json_object('contacts', ${observedAssessed})))),
    'outcome', json_object('healthBefore', json_extract(payload_json, '$.evidence.outcome.healthBefore'),
      'healthAfter', json_extract(payload_json, '$.evidence.outcome.healthAfter'), 'threats', ${nearestThreat})))`;
  const deathProjection = `json_object('dimension', json_extract(payload_json, '$.dimension'), 'position', json(json_extract(payload_json, '$.position')),
    'context', json_object('place', json_object('hostiles', json(json_extract(payload_json, '$.context.place.hostiles')))))`;
  const newest = (type: string, projection: string, filter: string): string =>
    `SELECT * FROM (SELECT event_type, observed_at, ${projection} AS payload_json FROM main.events WHERE bot_id = '${botId}' AND event_type = '${type}' AND ${filter} ORDER BY event_id DESC LIMIT ${DANGER_ROW_LIMIT})`;
  return `${newest("player_death", deathProjection, "json_type(payload_json, '$.position') = 'object'")} UNION ALL ${newest("survival_outcome", hurtProjection, hurtFilter)}`;
}

function withinReach(danger: Danger, place: { readonly x: number; readonly z: number }): boolean {
  const dx = danger.position.x - place.x;
  const dz = danger.position.z - place.z;
  return dx * dx + dz * dz <= danger.reach * danger.reach;
}

function minutesAgo(danger: Danger, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - Date.parse(danger.at)) / MINUTE_MS));
}

function article(name: string): string {
  return /^[aeiou]/iu.test(name) ? "an" : "a";
}

function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words[0]} and ${words[1]}`;
}

function deathWords(danger: Danger, minutes: number): string {
  const groups = danger.threats.slice(0, CLAUSE_GROUPS).map((threat) => `${threat.name} x${threat.count}`);
  const hostiles = groups.length > 0 ? ` (${groups.join(", ")} there)` : "";
  return `, where you died ${minutes} min ago${hostiles}`;
}

function hurtWords(danger: Danger, minutes: number): string {
  const attackers = danger.threats.slice(0, CLAUSE_GROUPS).map((threat) => (threat.count === 1 ? `${article(threat.name)} ${threat.name}` : `${threat.name}s`));
  return `, where ${joinWords(attackers)} hurt you ${minutes} min ago`;
}

/**
 * The record that speaks for a place, or undefined when none is in reach: a record matches when the place lies within its
 * reach horizontally and in the same dimension (a hurt matches any). The newest record speaks; a death speaks instead of
 * a hurt of its own minute.
 */
export function dangerAt(dangers: readonly Danger[], place: { readonly x: number; readonly z: number }, dimension: string, nowMs: number): Danger | undefined {
  const matches = dangers
    .filter((danger) => withinReach(danger, place) && (danger.dimension === null || sameDimension(danger.dimension, dimension)))
    .sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
  const newest = matches[0];
  if (newest === undefined || newest.died) return newest;
  const minutes = minutesAgo(newest, nowMs);
  return matches.find((danger) => danger.died && minutesAgo(danger, nowMs) === minutes) ?? newest;
}

/** The clause a place's text adds, or "" when no record is in reach (the words of {@link dangerAt}'s record). */
export function dangerClause(dangers: readonly Danger[], place: { readonly x: number; readonly z: number }, dimension: string, nowMs: number): string {
  const danger = dangerAt(dangers, place, dimension, nowMs);
  if (danger === undefined) return "";
  if (danger.died) return deathWords(danger, minutesAgo(danger, nowMs));
  return hurtWords(danger, minutesAgo(danger, nowMs));
}

/**
 * Owns this bot's danger records: read again after DANGER_REFRESH_MS on the monotonic clock, the old list kept when a
 * read fails. The clock is monotonic because WSL steps the wall clock back (monotonic-clock.ts).
 */
export class DangerStore {
  private list: readonly Danger[] = [];
  private readAt: number | null = null;

  /** `now` is a `monotonicNow()` reading. */
  async read(username: string, query: DangerQuery, now: number): Promise<readonly Danger[]> {
    if (this.readAt !== null && now - this.readAt < DANGER_REFRESH_MS) return this.list;
    this.readAt = now;
    try {
      this.list = parseDangers(await query(dangerQuery(username)));
    } catch {
      // A failed read keeps the list it had: the next read is 10 s later.
    }
    return this.list;
  }

  /** The snapshot with this bot's dangers beside it. */
  async withDangers<T extends object>(snapshot: T, username: string, query: DangerQuery): Promise<T & { readonly dangers: readonly Danger[] }> {
    return { ...snapshot, dangers: await this.read(username, query, monotonicNow()) };
  }
}
