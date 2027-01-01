// Why the audit says a cell was left, from the build's last look at it.
import type { BuildCellState } from "../../navigation/processes/building/build-process.js";
import type { LeftReason } from "./contract.js";

/** The reason a cell in `state` is left wrong; null for one that holds its block. */
export function leftReason(state: BuildCellState): LeftReason | null {
  switch (state.kind) {
    case "correct":
      return null;
    case "blocked":
    case "diggable":
      return "holds_another_block";
    case "covered":
      return "covered_on_every_side";
    case "unsupported":
      return "nothing_to_place_against";
    case "not_carried":
      return "block_not_carried";
    case "would_enclose":
      return "would_seal_bot_in";
    case "occupied":
      return "bot_stands_in_it";
    case "unloaded":
      return "not_loaded";
    case "refused":
      return "refused";
    case "placeable":
    case "usable":
      // Still workable when the run ended, which the stop reason explains.
      return "not_reached";
  }
}
