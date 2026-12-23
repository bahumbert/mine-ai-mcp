// The kind of a cell the fake cannot read, moved out of testing.ts to keep it within its line budget (its block names stay there).
import type { BlockKind } from "./runtime-client.ts";

/** The kind of a cell a box read cannot read (an unloaded chunk): nothing known, nothing claimed; as the runtime's `UNKNOWN_BOX_KIND` (`src/actions/view-blocks/view-blocks.ts:136`). */
export const UNKNOWN_BOX_KIND: BlockKind = { tool: null, solid: false, fullCube: false, harvest: null, emitLight: 0, tags: [], known: false };
