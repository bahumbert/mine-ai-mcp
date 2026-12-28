// Execute sign scenario steps and check their observed results.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { nearestClearSite, siteBox } from "#brain/building/house-site.ts";
import { FACINGS } from "#brain/building/blueprint.ts";
import { ownSiteRule } from "#brain/building/new-site.ts";
import { builderStand, planTemplate, siteAt } from "#brain/building/plan.ts";
import { templateFor } from "#brain/building/templates.ts";
import { claimsOver } from "#brain/protected-areas.ts";
import { ownRegionsSql, protectedAreaOfRow, type ProtectedArea } from "#brain/runtime-regions.ts";
import { signClaimOfRow, signClaimsQuery, type SignClaimFact } from "#brain/runtime-signs.ts";
import { arenaActionInput, type ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext, ScenarioCall } from "../scenario.ts";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { checkHouseUnseen } from "./house-unseen.ts";
import { buildInput, partInputs } from "./template-build.ts";

const inputSchema = z.record(z.string(), z.unknown());
/** A block cell in the lane's world coordinates (a claim check's cells are parsed into the lane by `arenaCell`). */
type Cell = { x: number; y: number; z: number };
const expectationSchema = z.strictObject({ status: z.enum(["succeeded", "failed", "partial"]), errorContains: z.string().optional() });
const expectedSchema = z.union([expectationSchema, z.strictObject({ anyOf: z.array(expectationSchema).min(1) })]);
/** The steps of the YAML; the claim checks' cells read as lane cells of `frame`. */
const stepsSchemaFor = (frame: ArenaFrame) => z.strictObject({ steps: z.array(stepSchemaFor(frame)).min(1) });
const stepSchemaFor = (frame: ArenaFrame) => z.union([
  z.strictObject({ call: z.string(), input: inputSchema, expect: expectedSchema.optional(), save: z.string().optional() }),
  z.strictObject({ cancel: z.string(), input: inputSchema }),
  z.strictObject({ firstReady: z.string(), save: z.string() }),
  z.strictObject({ waitServerTicks: z.number().int().positive() }),
  z.strictObject({ check: z.literal("confirmed") }),
  z.strictObject({ check: z.literal("signPresent") }),
  z.strictObject({ check: z.literal("signAbsent") }),
  z.strictObject({ check: z.literal("signState"), frontAny: z.array(z.array(z.string())).min(1) }),
  z.strictObject({ check: z.literal("signLines"), at: inputSchema, front: z.array(z.string()), back: z.array(z.string()).optional() }),
  z.strictObject({ check: z.literal("claim"), sign: arenaCell(frame), owner: z.string(), kind: z.enum(["structure", "area"]), min: arenaCell(frame), max: arenaCell(frame) }),
  z.strictObject({ check: z.literal("noClaim"), sign: arenaCell(frame) }),
  z.strictObject({ check: z.literal("seenRow"), owner: z.string().min(1), kind: z.enum(["home", "farm", "pen"]).optional(), count: z.number().int().positive().default(1) }),
  z.strictObject({ remove: arenaCell(frame) }),
  z.strictObject({ check: z.literal("siteKeepsOff"), owner: z.string(), template: z.string().min(1), door: arenaCell(frame), facing: z.enum(FACINGS).default("north") }),
  z.strictObject({ check: z.literal("houseUnseen"), block: z.string().min(1), cells: z.array(arenaCell(frame)).min(1), count: z.number().int().nonnegative() }),
]);
type Step = z.output<ReturnType<typeof stepSchemaFor>>;

/** Resolve saved result paths within an input, preserving literal values. */
function resolveSavedReferences(value: unknown, saved: Record<string, unknown>): unknown {
  if (typeof value === "string" && value.startsWith("$")) {
    return value.slice(1).split(".").reduce<unknown>((current, key) =>
      current !== null && typeof current === "object" ? (current as Record<string, unknown>)[key] : undefined, saved);
  }
  if (Array.isArray(value)) return value.map((item) => resolveSavedReferences(item, saved));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveSavedReferences(item, saved)]));
  return value;
}

/** Cancel on the target packet, or after five server ticks; never credit an unsent cut. */
async function cancelSign(context: ScenarioContext, action: string, input: Record<string, unknown>): Promise<string | null> {
  const client = context.bot._client;
  const write = client.write;
  const x = Number(input.x), y = Number(input.y), z = Number(input.z);
  const faces: Record<string, [number, number, number]> = { north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0] };
  const directions: Record<string, number> = { north: 2, south: 3, west: 4, east: 5 };
  const direction = input.fill_blank || input.attach === "wall" ? directions[String(input.facing)] : 1;
  const face = input.fill_blank ? [0, 0, 0] : input.attach === "wall" ? faces[String(input.facing)] ?? [0, 0, 0] : [0, 1, 0];
  const support = [x - face[0]!, y - face[1]!, z - face[2]!];
  let sent!: () => void;
  const packet = new Promise<"sent">((done) => { sent = () => done("sent"); });
  const stopWait = new AbortController();
  const fiveTicks = waitServerTicks(context.bot, 5, { signal: stopWait.signal })
    .then((outcome) => outcome === "stalled" ? "stalled" as const : "ticks" as const)
    .catch(() => "cancelled" as const);
  client.write = function (this: unknown, name: string, params: unknown) {
    const result = write.call(this, name, params);
    const packetData = params as { location?: { x: number; y: number; z: number }; direction?: number };
    const location = packetData.location;
    if (name === "block_place" && packetData.direction === direction && location?.x === support[0] && location.y === support[1] && location.z === support[2]) sent();
    return result;
  } as typeof client.write;
  try {
    const pending = context.call(action, input);
    const first = await Promise.race([packet, pending.then(() => "settled" as const), fiveTicks]);
    if (first === "settled" || first === "cancelled") return `Action ${first} before cancellation`;
    const cancel = await context.call("cancel_foreground_action", { reason: "scenario cancellation" });
    const stopped = await pending;
    if (first === "stalled") return "Server clock stalled before cancellation";
    if (first !== "sent") return "Cancellation occurred before the target packet";
    if (cancel.result.status !== "succeeded" || stopped.result.status !== "cancelled") return `Cancellation failed: ${cancel.summary}; ${stopped.summary}`;
    return null;
  } finally {
    client.write = write;
    stopWait.abort();
  }
}

/** Select the first family member for which the runtime reports a ready plan. */
async function firstReady(context: ScenarioContext, members: unknown): Promise<string | undefined> {
  if (!Array.isArray(members)) return undefined;
  for (const member of members) {
    if (typeof member !== "string") continue;
    const answer = await context.call("view_crafting_requirements", { items: [{ item_name: member, count: 1 }] });
    const result = answer.result as unknown as { requirements?: { plan?: { status?: string } } };
    if (answer.result.status === "succeeded" && result.requirements?.plan?.status === "ready") return member;
  }
  return undefined;
}

const sameCell = (a: Cell, b: Cell) => a.x === b.x && a.y === b.y && a.z === b.z;
const cellText = ({ x, y, z }: Cell) => `${x} ${y} ${z}`;

/**
 * Poll at the sign watch's own cadence (it scans at most every 40 world ticks): a wait of 20 server ticks, which
 * `waitServerTicks` grows by one time packet's margin, so a poll comes every 40 server ticks on a steady clock.
 */
const CLAIM_POLL_TICKS = 20;
/** Ten scans' cadence: a claim the watch should have written by then is missing (server ticks, so 10 tps gets the same game time). */
const CLAIM_WITHIN_TICKS = 400;

/** The rows of one `query_bot_data` statement; null when the call did not succeed. */
async function queryRows(context: ScenarioContext, sql: string): Promise<(string | number | null)[][] | null> {
  const answer = await context.call("query_bot_data", { sql });
  const query = (answer.result as unknown as { query?: { rows?: (string | number | null)[][] } }).query;
  return answer.result.status === "succeeded" ? query?.rows ?? [] : null;
}

/**
 * Others' claims as the brain reads them (`signClaimsQuery` for this bot). The nearest-first order is taken from a fixed
 * origin, so the statement is the same in every lane: this bot's data holds only the few claims of its own arena, all read.
 */
async function othersClaims(context: ScenarioContext): Promise<SignClaimFact[] | null> {
  const rows = await queryRows(context, signClaimsQuery(context.bot.username, { position: { x: 0, y: 0, z: 0 }, dimension: context.bot.game.dimension }));
  return rows === null ? null : rows.map(signClaimOfRow);
}

/** The protected boxes this bot created (its own store: the zone watch's seen rows are its own too); null when the query failed. */
async function ownAreas(context: ScenarioContext): Promise<ProtectedArea[] | null> {
  const rows = await queryRows(context, ownRegionsSql(context.bot.username));
  return rows === null ? null : rows.map((row) => protectedAreaOfRow(row));
}

/** Poll `probe` after each wait of {@link CLAIM_POLL_TICKS} server ticks until it gives a value, at most {@link CLAIM_WITHIN_TICKS}; the last miss otherwise. */
async function pollClaims<T>(context: ScenarioContext, probe: () => Promise<{ value: T } | { miss: string }>): Promise<{ value: T } | { miss: string }> {
  const startedAge = context.bot.time.age;
  for (;;) {
    const outcome = await probe();
    if ("value" in outcome) return outcome;
    if (context.bot.time.age - startedAge >= CLAIM_WITHIN_TICKS) return { miss: `${outcome.miss} after ${context.bot.time.age - startedAge} server ticks` };
    if (await waitServerTicks(context.bot, CLAIM_POLL_TICKS) === "stalled") return { miss: `${outcome.miss}; the server clock stalled` };
  }
}

/** The claim of the sign at `sign` as others' claims read it: owner, kind and box as written, not pending. */
async function checkClaim(context: ScenarioContext, step: { sign: Cell; owner: string; kind: "structure" | "area"; min: Cell; max: Cell }): Promise<string | null> {
  const { sign, min, max } = step;
  const found = await pollClaims<SignClaimFact>(context, async () => {
    const claims = await othersClaims(context);
    if (claims === null) return { miss: "query_bot_data failed" };
    const claim = claims.find((entry) => sameCell(entry.sign, sign));
    return claim === undefined ? { miss: `no claim of the sign at ${cellText(sign)} among ${claims.length} read` } : { value: claim };
  });
  if ("miss" in found) return found.miss;
  const claim = found.value;
  const wrong = [
    claim.owner === step.owner ? null : `owner ${JSON.stringify(claim.owner)}, wants ${JSON.stringify(step.owner)}`,
    claim.kind === step.kind ? null : `kind ${claim.kind}, wants ${step.kind}`,
    !claim.pending ? null : "pending",
    sameCell(claim.min, min) && sameCell(claim.max, max) ? null : `box ${cellText(claim.min)} .. ${cellText(claim.max)}, wants ${cellText(min)} .. ${cellText(max)}`,
  ].filter((problem) => problem !== null);
  return wrong.length === 0 ? null : `The claim of the sign at ${cellText(sign)} is wrong: ${wrong.join("; ")}`;
}

/** The sign at `sign` still remembered, its claim row gone (own rows included). */
async function checkNoClaim(context: ScenarioContext, step: { sign: Cell }): Promise<string | null> {
  const { sign } = step;
  const sql = "SELECT s.block_x, s.block_y, s.block_z, c.owner FROM observed_signs s LEFT JOIN observed_claims c USING (sign_key)";
  const found = await pollClaims(context, async () => {
    const rows = await queryRows(context, sql);
    if (rows === null) return { miss: "query_bot_data failed" };
    const row = rows.find(([x, y, z]) => sameCell({ x: Number(x), y: Number(y), z: Number(z) }, sign));
    if (row === undefined) return { miss: `the sign at ${cellText(sign)} is not remembered` };
    return row[3] === null ? { value: true } : { miss: `the sign at ${cellText(sign)} still claims for ${JSON.stringify(row[3])}` };
  });
  return "miss" in found ? found.miss : null;
}

/**
 * The zone watch's seen rows: the step waits until this bot's store holds `count` seen rows of `owner` (of plot `kind`
 * when given), the state the zone pass writes from the signs and the world (a server answer read as a state, polled at
 * the claim cadence).
 */
async function checkSeenRow(context: ScenarioContext, step: { owner: string; kind?: "home" | "farm" | "pen"; count: number }): Promise<string | null> {
  const found = await pollClaims<ProtectedArea[]>(context, async () => {
    const areas = await ownAreas(context);
    if (areas === null) return { miss: "query_bot_data failed" };
    const seen = areas.filter((area) => area.seen === true && area.owner === step.owner && (step.kind === undefined || area.plot?.kind === step.kind));
    return seen.length >= step.count
      ? { value: seen }
      : { miss: `${seen.length} seen ${step.kind ?? "area"} row(s) of ${JSON.stringify(step.owner)}, wants ${step.count}, among ${areas.length} rows` };
  });
  return "miss" in found ? found.miss : null;
}

/**
 * The brain's site rule against a real claim: the actor's house planned at `door` overlaps the claim of `owner`
 * (`claimsOver`), the nearest clear site does not, and the house is built there call by call as `build` sends it
 * (`partInputs`); the scenario's goals read the claimed walls and the new house on the server. The clear site is the
 * brain's own (`ownSiteRule`: the zone's distance and the search reach of a known base), read once the owner's seen home
 * row is stored; the actor walks to its builder stand before the first part.
 */
async function checkSiteKeepsOff(context: ScenarioContext, step: { owner: string; template: string; door: Cell; facing: (typeof FACINGS)[number] }): Promise<string | null> {
  const template = templateFor(step.template);
  if (template === undefined) return `No template ${step.template}`;
  const claims = await othersClaims(context);
  if (claims === null) return "query_bot_data failed";
  const asked = planTemplate(template, { door: step.door, facing: step.facing });
  if (!claimsOver(claims, siteBox(asked)).some((claim) => claim.owner === step.owner)) return `The site at ${cellText(asked.site.door)} overlaps no claim of ${JSON.stringify(step.owner)} (${claims.length} claims read)`;
  const stored = await pollClaims<ProtectedArea[]>(context, async () => {
    const areas = await ownAreas(context);
    if (areas === null) return { miss: "query_bot_data failed" };
    return areas.some((area) => area.seen === true && area.owner === step.owner && area.plot?.kind === "home")
      ? { value: areas }
      : { miss: `no seen home row of ${JSON.stringify(step.owner)} among ${areas.length} rows` };
  });
  if ("miss" in stored) return stored.miss;
  const rule = ownSiteRule(stored.value, context.bot.username, context.bot.game.dimension);
  const blockers = [...claims, ...stored.value].map(({ min, max }) => ({ min, max }));
  const clear = nearestClearSite(blockers, template, asked.site, null, undefined, rule.fits, rule.reach);
  if (clear === null) return `No clear site near ${cellText(asked.site.door)}`;
  const plan = planTemplate(template, siteAt(clear, null));
  const over = claimsOver(claims, siteBox(plan));
  if (over.length > 0) return `The clear site at ${cellText(clear)} overlaps the claim of ${JSON.stringify(over[0]!.owner)}`;
  const stand = builderStand(plan.site);
  const walked = await context.call("navigate", { x: stand.x, y: stand.y, z: stand.z });
  if (walked.result.status !== "succeeded") return `Navigate to the builder stand ${cellText(stand)} read ${walked.result.status}: ${walked.summary}`;
  for (const [index, part] of partInputs(plan, false).entries()) {
    if (part === null) continue;
    const call = await context.call("build_structure", buildInput(part, false));
    if (call.result.status !== "succeeded") return `Build call ${index + 1} at the clear site ${cellText(clear)} read ${call.result.status}: ${call.summary}`;
  }
  return null;
}

/**
 * The server takes the block at `cell` away with its own command (`/setblock air`), so the bot never digs it; the step
 * ends when the bot's copy of the world shows air, a server answer read as a state, bounded by the server's answer ticks.
 */
async function removeByServer(context: ScenarioContext, cell: Cell): Promise<string | null> {
  const { bot } = context;
  const at = new Vec3(cell.x, cell.y, cell.z);
  if (bot.blockAt(at)?.name === "air") return `${cellText(cell)} is already air: there is nothing for the server to remove`;
  bot.chat(`/setblock ${cellText(cell)} air`);
  const waited = await waitServerTicks(bot, SERVER_ANSWER_TICKS, { until: () => bot.blockAt(at)?.name === "air" });
  if (waited === "stalled") return `The server's clock stood still while ${cellText(cell)} was cleared`;
  return bot.blockAt(at)?.name === "air" ? null : `The server did not clear ${cellText(cell)} within its answer ticks`;
}

/** Run the checks that make their own reads (claims, a house's unseen cells); undefined for a step that is not one. */
async function readingCheck(context: ScenarioContext, step: Step): Promise<string | null | undefined> {
  if (!("check" in step)) return undefined;
  if (step.check === "claim") return checkClaim(context, step);
  if (step.check === "noClaim") return checkNoClaim(context, step);
  if (step.check === "seenRow") return checkSeenRow(context, step);
  if (step.check === "siteKeepsOff") return checkSiteKeepsOff(context, step);
  if (step.check === "houseUnseen") return checkHouseUnseen(context, step);
  return undefined;
}

/** Run the declared calls and stop on the first unexpected result. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { steps } = stepsSchemaFor(context.arena).parse(context.scenario.params);
  const saved: Record<string, unknown> = {};
  let last: ScenarioCall | undefined;
  for (const step of steps) {
    if ("waitServerTicks" in step) {
      if (await waitServerTicks(context.bot, step.waitServerTicks) === "stalled") return { status: "failed", detail: "Server clock stalled" };
      continue;
    }
    if ("cancel" in step) {
      const input = arenaActionInput(resolveSavedReferences(step.input, saved) as Record<string, unknown>, context.arena);
      const error = await cancelSign(context, step.cancel, input);
      if (error) return { status: "failed", detail: error };
      continue;
    }
    if ("remove" in step) {
      const failure = await removeByServer(context, step.remove);
      if (failure !== null) return { status: "failed", detail: failure };
      continue;
    }
    const checkFailure = await readingCheck(context, step);
    if (checkFailure !== undefined) {
      if (checkFailure !== null) return { status: "failed", detail: checkFailure };
      continue;
    }
    if ("firstReady" in step) {
      const ready = await firstReady(context, resolveSavedReferences(step.firstReady, saved));
      if (!ready) return { status: "failed", detail: "No ready family member" };
      saved[step.save] = ready;
      continue;
    }
    if ("check" in step && step.check === "confirmed") {
      const result = last?.result as unknown as { sign?: { confirmed?: boolean } } | undefined;
      if (!result?.sign?.confirmed) return { status: "failed", detail: "Sign text was not confirmed" };
      continue;
    }
    if ("check" in step && step.check === "signPresent") {
      const result = last?.result as unknown as { signs?: { known: boolean }[] } | undefined;
      if (last?.result.status !== "succeeded" || result?.signs?.length !== 1 || !result.signs[0]?.known) return { status: "failed", detail: "No known sign after cancellation" };
      continue;
    }
    if ("check" in step && step.check === "signAbsent") {
      const result = last?.result as unknown as { signs?: unknown[] } | undefined;
      if (last?.result.status !== "succeeded" || result?.signs?.length !== 0) return { status: "failed", detail: "A sign remains at the cell" };
      continue;
    }
    if ("check" in step && step.check === "signState") {
      const result = last?.result as unknown as { signs?: { known: boolean; front: string[]; back: string[] }[] } | undefined;
      const sign = result?.signs?.[0];
      if (last?.result.status !== "succeeded" || result?.signs?.length !== 1 || !sign?.known || !step.frontAny.some((front) => JSON.stringify(front) === JSON.stringify(sign.front)) || JSON.stringify(sign.back) !== JSON.stringify(["", "", "", ""])) return { status: "failed", detail: "Unexpected sign state after cancellation" };
      continue;
    }
    if ("check" in step && step.check === "signLines") {
      const at = arenaActionInput(step.at, context.arena) as Record<string, unknown>;
      const read = await context.call("read_signs", at);
      const result = read.result as unknown as { status: string; signs?: { known: boolean; front: string[]; back: string[] }[] };
      const sign = result.signs?.[0];
      if (result.status !== "succeeded" || !sign?.known || JSON.stringify(sign.front) !== JSON.stringify(step.front) || (step.back !== undefined && JSON.stringify(sign.back) !== JSON.stringify(step.back))) return { status: "failed", detail: `Sign text mismatch: ${read.summary}` };
      continue;
    }
    if (!("call" in step)) return { status: "failed", detail: "Invalid sign step" };
    last = await context.call(step.call, arenaActionInput(resolveSavedReferences(step.input, saved) as Record<string, unknown>, context.arena));
    const expected = step.expect;
    const result = last.result;
    const choices = expected && "anyOf" in expected ? expected.anyOf : [expected ?? { status: "succeeded" as const }];
    const matches = choices.some((choice) => result.status === (choice.status ?? "succeeded") && (!choice.errorContains || ("error" in result && result.error.includes(choice.errorContains))));
    if (("kind" in result && result.kind === "runtime_failure") || !matches) return { status: "failed", detail: last.summary };
    if (typeof step.save === "string") saved[step.save] = result;
  }
  return { status: "succeeded", detail: "Sign steps completed" };
}
