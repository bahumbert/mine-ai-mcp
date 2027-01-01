// Observe a hurt actor with andesite in its bag and a skeleton in sight: the hide rings the actor with the carried blocks, digs no shaft under it.
import assert from "node:assert/strict";
import { z } from "zod";
import { arenaCell, arenaPoint } from "../arena/params.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioContext } from "../scenario.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

type Cell = { readonly x: number; readonly y: number; readonly z: number };

/** The hide's own result, wherever the outcome receipt keeps it (the receipt's evidence is a tree of facts). */
function findHideResult(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if ("enclosed" in value && "capped" in value && "dug" in value) return value as Record<string, unknown>;
  for (const child of Object.values(value)) {
    const found = findHideResult(child);
    if (found) return found;
  }
  return undefined;
}

/** A block position as the `execute if block` / `unless block` argument text. */
const serverCell = (cell: Cell) => `${cell.x} ${cell.y} ${cell.z}`;

/** The hostile-reflex outcome, the first that ends the hide. */
function outcomeOf(events: readonly SurvivalReceipt[]): SurvivalReceipt | undefined {
  return events.find(event => event.source === "hostile_reflex" && event.kind === "outcome");
}

/** The hide policy is set to `when_exposed` and read back from the server's stored state. */
async function armHidePolicy(context: ScenarioContext, reason: string): Promise<void> {
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision, "policy revision unavailable");
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy.revision,
    changes: { combat: { hide: "when_exposed" } }, lifetime: { kind: "session" }, reason });
  assert.equal(policy.result.status, "succeeded", policy.summary);
  assert.equal((await context.call("view_status", {})).survivalPolicy?.effective.combat.hide, "when_exposed", "hide policy not stored");
}

/** The tagged NoAI bow skeleton: a ranged shooter the hide has to answer, confirmed by the server. */
async function summonShooter(context: ScenarioContext, shooter: readonly number[], tag: string): Promise<void> {
  assert.ok(await acknowledgedCommand(context, [`summon minecraft:skeleton ${shooter.join(" ")} {NoAI:1b,PersistenceRequired:1b,HandItems:[{id:"minecraft:bow",count:1},{}],Tags:["${tag}"]}`],
    `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "shooter not confirmed");
}

/** Server-confirmed state, floor first: no cell under the actor was dug to air (a shaft), then both cells east of the actor are solid. Each message names the hide result. */
async function assertFloorAndRing(context: ScenarioContext, ring: { feet: Cell; head: Cell }, floor: readonly Cell[], hide: Record<string, unknown>): Promise<void> {
  const seen = JSON.stringify(hide);
  for (const cell of floor) {
    assert.ok(await acknowledgedCommand(context, [], `unless block ${serverCell(cell)} air`), `cell under the actor was dug: ${serverCell(cell)}; hide ${seen}`);
  }
  assert.ok(await acknowledgedCommand(context, [], `unless block ${serverCell(ring.feet)} air`), `east feet cell is not solid; hide ${seen}`);
  assert.ok(await acknowledgedCommand(context, [], `unless block ${serverCell(ring.head)} air`), `east head cell is not solid; hide ${seen}`);
}

/** Arm the receipt observer and policy, summon the shooter, then clear the shooter in finally whatever happens. */
export async function run(context: ScenarioContext) {
  const p = z.object({
    shooter: arenaPoint(context.arena),
    feet: arenaCell(context.arena),
    head: arenaCell(context.arena),
    floor: z.array(arenaCell(context.arena)).min(1),
    observeTicks: z.number().int().positive(),
  }).parse(context.scenario.params);
  const { bot } = context;
  const tag = `hrc_${bot.username}`;
  const events: SurvivalReceipt[] = [];
  assert.ok(context.onSurvivalReceipt, "survival receipt observer missing");
  const stopReceipts = context.onSurvivalReceipt(receipt => { events.push(receipt); });
  let died = false;
  const onDeath = () => { died = true; };
  bot.on("death", onDeath);
  const claimed = () => events.some(event => event.source === "hostile_reflex" && event.kind === "claim");
  let success: { status: "succeeded"; detail: string } | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await armHidePolicy(context, "Hide rings the actor with carried blocks (combat hide-ring-carried)");
    await summonShooter(context, p.shooter, tag);
    // The hide claims the body from the hurt, exposed contact.
    await waitServerTicksOrStall(context, p.observeTicks, () => claimed() || died);
    assert.ok(claimed(), died ? "actor died before the hide claimed the body"
      : `no hostile claim within ${p.observeTicks} ticks; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    // The hide then holds 1,800 server ticks (`recovery_timeout_ms` 90 s, `src/survival/policy/combat/contract.ts:106`) before its outcome.
    await waitServerTicksOrStall(context, p.observeTicks, () => outcomeOf(events) !== undefined || died);
    assert.ok(!died, "actor died during the hide");
    const outcome = outcomeOf(events);
    assert.ok(outcome, `hide outcome missing within ${p.observeTicks} ticks; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    const response = (outcome.evidence as { response?: unknown }).response;
    assert.equal(response, "hide", `the reflex answered with ${String(response)}, not hide`);
    const hide = findHideResult(outcome.evidence);
    assert.ok(hide, `hide result missing from the outcome: ${JSON.stringify(outcome.evidence)}`);
    await assertFloorAndRing(context, { feet: p.feet, head: p.head }, p.floor, hide);
    assert.equal(bot.health, 4, `actor health ${bot.health}, not 4`);
    success = { status: "succeeded", detail: JSON.stringify({ hide, feet: p.feet, head: p.head, receipts: events.map(e => [e.source, e.kind]) }) };
  } catch (error) {
    failure = { error };
  } finally {
    stopReceipts();
    bot.off("death", onDeath);
    try { await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`); } catch (error) { failure ??= { error }; }
  }
  if (failure || !success) {
    const error = failure?.error;
    throw error instanceof Error ? error : new Error(`hide ring carried: ${String(error)}`);
  }
  return success;
}
