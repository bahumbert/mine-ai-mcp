import { randomUUID } from "node:crypto";
import { z } from "zod";
import { observedWriteGuardOf, settleObservedWrite, type SqlBotData } from "../../bot-data/index.js";
import type { BotDataOperation } from "../../bot-data/bot-data-operations.js";
import { beginThrowOp, finishThrowOp, observeThrowOp, readThrowsOp } from "../../bot-data/operations/places.js";
import type { Position3 } from "../../utils/index.js";
import { pointSchema } from "./contract.js";

const throwSchema = z.object({
  throw_id: z.string(),
  entity_uuid: z.string().nullable(),
  start_json: z
    .string()
    .transform((text) => pointSchema.parse(JSON.parse(text)))
    .nullable(),
  end_json: z
    .string()
    .transform((text) => pointSchema.parse(JSON.parse(text)))
    .nullable(),
  state: z.enum(["pending", "tracking", "observed", "incomplete"]),
});
export type SavedThrow = z.output<typeof throwSchema>;

/**
 * The search's throws, read once when it opens and kept in memory. Each change updates that memory at once and is then
 * sent to the store, so a later read by this search sees it. A refused change is logged once and not thrown by the
 * listener that made it; the locate awaits `settled` after each throw and ends with the refusal.
 * The database identity supplies the world; every search additionally belongs to one bot and dimension.
 */
export class StrongholdThrows {
  private readonly saved: SavedThrow[];
  private readonly writes: Promise<unknown>[] = [];

  private constructor(
    readonly data: SqlBotData,
    readonly botId: string,
    readonly dimension: string,
    readonly searchId: string,
    saved: SavedThrow[],
  ) {
    this.saved = saved;
  }

  /** Read the search's saved throws once, then return the store that serves them from memory. */
  static async open(data: SqlBotData, botId: string, dimension: string, searchId: string): Promise<StrongholdThrows> {
    const store = new StrongholdThrows(data, botId, dimension, searchId, []);
    await store.reload();
    return store;
  }

  read(): SavedThrow[] {
    return structuredClone(this.saved);
  }

  /** Runs one change on the store without waiting; `settled` tells the caller whether it all landed. */
  private write<A>(operation: BotDataOperation<A, void>, args: A): void {
    const done = this.data.run(operation, args);
    settleObservedWrite(observedWriteGuardOf(this.data, "stronghold-throws"), done);
    this.writes.push(done);
  }

  /**
   * Resolves once every change made so far has landed in the store, or rejects with the first refusal: a search
   * the store lost must not be reported as saved, so a throw's caller awaits this before it reads its bearing.
   */
  async settled(): Promise<void> {
    const results = await Promise.allSettled(this.writes.splice(0));
    const refused = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (!refused) return;
    // Memory was ahead of the store: list only what the store holds (left as it is if the store cannot be read).
    await this.reload().catch(() => {});
    throw new Error(
      `The eye throw could not be saved: ${refused.reason instanceof Error ? refused.reason.message : String(refused.reason)}. ` +
        "The eye is spent; call locate_stronghold again with the same search_id to continue.",
    );
  }

  /**
   * Replaces the list with what the store holds now and returns it. A flight a cancelled locate left in the air writes
   * through that locate's own store: a locate that waited for it reloads, or it would read the throw as it was at open.
   */
  async reload(): Promise<SavedThrow[]> {
    const found = await this.data.run(readThrowsOp, { botId: this.botId, dimension: this.dimension, searchId: this.searchId });
    this.saved.splice(0, this.saved.length, ...found.map((row) => throwSchema.parse(row)));
    return this.read();
  }

  /** The list once every change has landed: the read a throw's caller makes before it trusts the bearing. */
  async readSettled(): Promise<SavedThrow[]> {
    await this.settled();
    return this.read();
  }

  begin(position: Position3): string {
    const id = randomUUID();
    this.saved.push({ throw_id: id, entity_uuid: null, start_json: null, end_json: null, state: "pending" });
    this.write(beginThrowOp, {
      id,
      botId: this.botId,
      dimension: this.dimension,
      searchId: this.searchId,
      thrownAt: new Date().toISOString(),
      position: { x: position.x, y: position.y, z: position.z },
    });
    return id;
  }

  observe(id: string, uuid: string, start: Position3, end: Position3): void {
    const dx = end.x - start.x;
    const dz = end.z - start.z;
    const heading = Math.hypot(dx, dz) >= 1 ? ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360 : null;
    const startPoint = { x: start.x, y: start.y, z: start.z };
    const endPoint = { x: end.x, y: end.y, z: end.z };
    const saved = this.saved.find((row) => row.throw_id === id);
    if (saved) Object.assign(saved, { entity_uuid: uuid, start_json: startPoint, end_json: endPoint, state: "tracking" });
    this.write(observeThrowOp, {
      id,
      uuid,
      start: startPoint,
      end: endPoint,
      heading,
      observedAt: new Date().toISOString(),
    });
  }

  finish(id: string, state: "observed" | "incomplete"): void {
    const saved = this.saved.find((row) => row.throw_id === id);
    if (saved) saved.state = state;
    this.write(finishThrowOp, { id, state });
  }
}
