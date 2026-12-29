// What a step's skill needs of the bots of its brain and of its village: the chest board, the move, the help and the wall.
import type { Step } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import type { SkillContext } from "../skills.ts";
import type { HelpHost } from "../village/help.ts";
import type { VillageMoveState } from "../village/move.ts";
import { markWallStale } from "../village/wall-memo.ts";
import { wallMemoFor } from "../village/wall-watch.ts";
import { isListedAgent } from "../words-carry.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { isOwnGoal, type Work } from "./work.ts";

/** What these parts read from the agent the step runner belongs to (`StepRunnerHost`). */
interface VillageContextHost {
  readonly options: AgentOptions;
  readonly memory: AgentMemory;
  readonly relations: AgentRelations | null;
  readonly help?: HelpHost;
  readonly villageMove?: VillageMoveState | null;
}

/** What the chest steps and `wait` need of the brain: the chest board, its waiting asks, which names are bots, where its whisper is recorded and the journal. Left out with relations off: no ask could be answered. */
export function chestContext(host: VillageContextHost): Pick<SkillContext, "chestBoard" | "awaitedAsk" | "isAgent" | "recordOwnWhisper" | "journal"> {
  const { chestBoard, otherAgents, journal } = host.options;
  if (chestBoard === undefined || host.relations === null) return {};
  const { recordOwnWhisper, chests } = host.relations;
  return { chestBoard, isAgent: (name) => isListedAgent(otherAgents, name), ...(chests !== null && { awaitedAsk: (owner: string) => chests.awaited(owner) }), ...(recordOwnWhisper !== undefined && { recordOwnWhisper }), ...(journal !== undefined && { journal }) };
}

/**
 * What the bot's move of house and its claim of a free one need: the pending move (with a village only) and the memory.
 * A `move_things` step also tells the trades what it takes out of the old chests: the bot's own, no partner's payment.
 */
export function moveContext(host: VillageContextHost, step: Step): Pick<SkillContext, "villageMove" | "houseClaim" | "takingOut"> {
  const { memory, options, villageMove, relations } = host;
  const hauls = step.skill === "move_things" && relations !== null;
  return { houseClaim: { memory, log: options.log }, ...(villageMove != null && { villageMove }), ...(hauls && { takingOut: (asked, before) => relations.trades.takingOut(asked, before) }) };
}

/** What `ask_help` needs: the village to ask, and whether the goal is the bot's own. Left out with no village. */
export function helpContext(host: VillageContextHost, work: Work): Pick<SkillContext, "help" | "ownObjective"> {
  return host.help === undefined ? {} : { help: host.help, ownObjective: isOwnGoal(work) };
}

/**
 * What a `wall` step needs: the board its claim goes on, the memo the wall watch reads into (marked stale once the step
 * changed the wall) and the `village_built` note of the cells it placed. Left out with no village board.
 */
export function wallContext(host: VillageContextHost): Pick<SkillContext, "wall"> {
  const board = host.options.villageBoard;
  if (board === undefined) return {};
  const { memory } = host;
  return { wall: {
    board,
    memo: (home) => wallMemoFor(memory.wall, home), stale: () => markWallStale(memory.wall.memo),
    // The prompt's list and the hint read these; the watch's own pass runs at goal calls alone.
    keepRead: (facts) => { memory.wall.facts = facts; },
    built: () => memory.wall.built,
    noteBuilt: (cells) => { memory.keepWallBuilt(cells); }, forget: (cells) => { memory.keepWallBuilt([], cells); },
    unseen: (cells) => { memory.wall.unsettled = [...memory.wall.unsettled, ...cells]; },
  } };
}
