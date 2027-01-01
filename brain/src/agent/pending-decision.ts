// What the situation decisions need from their agent, and the two things they keep waiting: a question and a stop.
import type { AgentOptions } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import type { LastDeath } from "../last-death.ts";
import type { KnownPlace, WorkInput } from "../mind.ts";
import type { OwedItem } from "../relations/items.ts";
import type { BotSnapshot, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { ShelterHole } from "../shelter/resume.ts";
import type { SituationView } from "./situation-options.ts";
import type { SituationInfo } from "./situations.ts";
import type { Work } from "./work.ts";

export interface DecisionsHost {
  readonly options: AgentOptions;
  readonly stack: Work[];
  places(): readonly KnownPlace[];
  farmOffered(): boolean;
  /** The hole the memory holds for this bot, whose way out a question names (`way-out.ts`). */
  shelter(): ShelterHole | null;
  /** Others' sign claims at the last read (a situation is raised at once, so it reads none of its own). */
  claims(): readonly SignClaimFact[];
  /** The carried kinds the small home's doorway is not shut with: the ones the shut-in step keeps back (`reservedKinds`). */
  reservedKinds(snapshot: BotSnapshot): ReadonlySet<string>;
  /** What agreed and held trades keep back: not counted for the doorway. */
  owed(): readonly OwedItem[];
  /** The protected areas the shelter search keeps out of (the same the dig flow reads). */
  areas(): readonly ProtectedArea[];
  /** The attacker's relation line as the relations write it (spec D7); null without relations. */
  relationLine(partner: string): string | null;
  /** How many times this partner hit the bot inside the count window, now (0 without relations). */
  recentHits(partner: string): number;
  /** Each status read of the body, for what is kept from the reads (the trades' ground lists). */
  seen?(snapshot: BotSnapshot): void;
  runSignal(): AbortSignal;
  wake(): void;
  /** Aborts the work-tier model call in flight, if any: a night or bedtime question just raised makes its answer stale. */
  stopWorkCall?(reason: Error): void;
  journal(event: BrainEvent): void;
  narrate(order: Work, line: string): void;
  /** Speaks one chat line now: a hit answer's `say` (spec 2026-12-23-relation-score-range section 5). */
  speak(line: string): void;
  /** The combat stance's view of the snapshot given; absent when the host has no stance. */
  combatStanceView?(snapshot: BotSnapshot): CombatStanceView;
  /** Whether a trip to this pile was tried from here with the same things carried (`FailedSteps.pileTried`): the respawn menu hides the offer then. */
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
  /** How the bot's recent pile trips went (`FailedSteps.tripOutcomes`): the go-back offer's label names them; absent: none. */
  readonly tripOutcomes?: (snapshot: BotSnapshot) => { readonly trips: number; readonly died: number };
  /** Whether a shut-in of the small home failed this night (`FailedSteps.homeShutInFailed`): the plain dig is offered beside it. */
  readonly shutInFailed?: (snapshot: BotSnapshot) => boolean;
  /** Whether the small home's door hangs, as a read found it, to be written so (`markHomeHung`). */
  readonly homeHung?: (door: Position, dimension: string, hung: boolean) => void;
}

export interface PendingDecision {
  readonly generation: number;
  readonly observedAtRaise: BotSnapshot | null;
  info: SituationInfo;
  running: Work | undefined;
  runningStep: Work["running"];
  ordinary: Work | undefined;
  order: Work | null;
  input: WorkInput;
  /** The menu as built, before any ground check: every request checks it again, so a retry reads the ground anew. */
  offered: SituationView;
  readonly controller: AbortController;
  /** Aborted when another decision is raised behind this one: a hungry question's food read gives way to it. */
  readonly yielding: AbortController;
  told: boolean;
}

export interface PendingStop {
  readonly situation: Work;
  readonly work: Work;
  readonly controller: AbortController;
  reading: boolean;
}
