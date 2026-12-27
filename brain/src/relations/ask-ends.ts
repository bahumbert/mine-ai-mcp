// The asker's side of how its asks end: a late answer is logged, a no or a silence is scored once.
import type { ChestAsksDeps } from "./chest-asks.ts";
import { opOf, saysNone, type ChestAsk } from "./chest-board.ts";
import { askedFor, itemsText, refusalBecause, whyRefused } from "./chest-lines.ts";

export class AskEnds {
  /** The asks whose end (refused, no answer, owner left) this bot has acted on. */
  private readonly ended = new WeakSet<ChestAsk>();
  private readonly lateLogged = new WeakSet<ChestAsk>();

  constructor(private readonly deps: ChestAsksDeps) {}

  /**
   * The asker's side of one ask: a late answer is logged; a refusal, no answer in time or an owner that left is acted on
   * once, and only an owner that had read the ask is scored for its silence. The ask stays for a newer one to replace.
   */
  async settle(ask: ChestAsk): Promise<void> {
    const { board, self, now, log } = this.deps;
    const what = itemsText(ask.items);
    const asked = askedFor(ask);
    const put = opOf(ask) === "put";
    // Before the return on an ended ask: the look at the deadline runs before a late reply lands.
    if (ask.late !== undefined && !this.lateLogged.has(ask)) {
      this.lateLogged.add(ask);
      log(`${ask.owner} answered ${ask.late} too late: nothing is lent`);
    }
    const state = board.state(ask.owner, self, now());
    if (this.ended.has(ask) || state === null || state === "waiting" || state === "lent") return;
    this.ended.add(ask);
    if (state === "left") return log(`${ask.owner} left the game: my ask ${asked} is over`);
    // A no for want of goods is no offence of the owner's to score, nor is the silence that no lands too late to end.
    const hadNone = `${ask.owner} had none of ${what} to lend me: not held against them`;
    if (state === "refused") {
      if (saysNone(whyRefused(ask))) return log(hadNone);
      return this.deps.score(ask.owner, "request_refused", put ? `refused to keep ${what} in their chest for you` : `refused to lend you ${what}${refusalBecause(ask)}`);
    }
    if (!this.deps.isOnline(ask.owner)) return log(`no answer to my ask ${asked}: ${ask.owner} is not in the game, so it is not held against them`);
    if (ask.player === true) return log(`no answer to my ask ${asked}: ${ask.owner} is a player, whose silence is not held against them`);
    if (ask.heard !== true) return log(`${ask.owner} had not read my ask ${asked} in time: no answer is not held against them`);
    if (ask.noneToLend === true) return log(hadNone);
    return this.deps.score(ask.owner, "request_ignored", put ? `did not answer when you asked to keep ${what} in their chest` : `did not answer when you asked for ${what} from their chest`);
  }
}
