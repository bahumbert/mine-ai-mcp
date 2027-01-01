// The brain's read of its own protected rows before each decision: a row the runtime wrote, dropped or turned into a village row reaches the list the models and the skills read.
import type { BotRuntime, ProtectedArea } from "../runtime-client.ts";
import { dropHomeSurvey } from "../building/site-survey.ts";

/** Whether two lists hold the same rows in the same order (each row compared as the runtime answered it). */
function sameRows(a: readonly ProtectedArea[], b: readonly ProtectedArea[]): boolean {
  return a.length === b.length && a.every((area, index) => JSON.stringify(area) === JSON.stringify(b[index]));
}

/** Keeps the bot's list of its own rows in step with the runtime; a failed or cut-short read keeps the last list and is logged once. */
export class AreaRefresh {
  private readFailing = false;

  /** `onChanged` runs when the rows changed: the land survey is dropped through it (see {@link AgentMemory}). */
  constructor(private readonly log: (line: string) => void, private readonly onChanged: () => void) {}

  /** The rows held are not those the surveys were made from: the home survey is dropped, and the land survey through `onChanged`. */
  changed(runtime: BotRuntime): void {
    dropHomeSurvey(runtime);
    this.onChanged();
  }

  /** Reads the bot's own rows again and replaces `areas` in place when they differ; the surveys are dropped with them. Never rejects. */
  async refresh(runtime: BotRuntime, areas: ProtectedArea[]): Promise<void> {
    const before = [...areas];
    let rows: readonly ProtectedArea[];
    try {
      const read = await runtime.readProtectedRegions();
      if (!read.complete) throw new Error("the read was cut short");
      rows = read.values;
    } catch (error) {
      if (!this.readFailing) this.log(`could not read its protected areas, so it keeps the ${areas.length} it knew: ${String(error)}`);
      this.readFailing = true;
      return;
    }
    this.readFailing = false;
    if (sameRows(areas, rows)) return;
    // A row a skill stored while this read was out is noted in `areas` (its write was acknowledged first): a read that
    // began before the write would drop it, so this read is left out and the next decision reads again.
    if (!sameRows(areas, before)) return;
    areas.splice(0, areas.length, ...rows);
    this.changed(runtime);
  }
}
