// The goal prompt with the small home, the weapon and armour needs, a house to build and a partner to trade with at
// once: what is said, in which order, and that the lines do not work against each other.
import assert from "node:assert/strict";
import test from "node:test";
import { stepKey } from "../actions.ts";
import { housesOf, TEMPLATES } from "../building/templates.ts";
import { planTemplate } from "../building/plan.ts";
import { TradeBoard } from "../relations/board.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { onClock, others } from "./agent-fixtures.test.ts";
import { acquaintanceNotes, ARMED, failedIronObjective, goalCall, HOME_DOOR, smallHomeNote, standingSmallHome } from "./trade-fixtures.test.ts";

const UNARMED = { melee: null, bow: null, arrows: 0, shield: null };
const NIGHT = { phase: "night", timeOfDay: 13_000, minutesUntilChange: 5, sleeping: false } as const;
const UNWORN = { worn: [{ slot: "head", item: null }], carried: [{ item: "iron_helmet", count: 1, slot: "head" }] };
type Scope = Parameters<typeof failedIronObjective>[0];
type Clock = Parameters<typeof goalCall>[0];

interface Scene {
  readonly combat: typeof UNARMED | typeof ARMED;
  readonly clock?: NonNullable<BotSnapshot["clock"]>;
  readonly armour?: NonNullable<BotSnapshot["armour"]>;
  /** The small home has its door and sign, and every material of a house is seen near: the real house is offered. */
  readonly signed?: boolean;
  /** It carries two blocks for the doorway, and its shut-in failed earlier tonight. */
  readonly failedShutIn?: boolean;
}

/** The second goal call of a bot whose own fetch of iron failed, at its small home, with Theo, a bot it has talked with. */
async function goalPrompt(t: Scope, clock: Clock, scene: Scene): Promise<string> {
  const bot = await failedIronObjective(t, { tradeBoard: new TradeBoard(), otherAgents: others("Theo") });
  const { runtime } = bot;
  runtime.notes.push(smallHomeNote({ signed: scene.signed === true }), ...acquaintanceNotes("Theo"));
  // The door line says what closing the doorway takes only for a home whose walls stand.
  if (scene.signed !== true) standingSmallHome(runtime);
  // The fake takes any name it does not know for a full block: the bread she carries is none, so it shuts no doorway.
  runtime.blockKindOverrides = { ...runtime.blockKindOverrides, bread: { fullCube: false } };
  runtime.snapshot = { ...runtime.snapshot, combat: scene.combat, ...(scene.clock !== undefined && { clock: scene.clock }), ...(scene.armour !== undefined && { armour: scene.armour }) };
  if (scene.signed === true) {
    runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
    runtime.world.set(`0,64,${HOME_DOOR.z}`, "oak_door");
    runtime.world.set("0,64,1", "oak_sign");
    const items = housesOf(TEMPLATES).flatMap((template) => planTemplate(template, { door: HOME_DOOR, facing: "north" }).bill.map((line) => line.item));
    runtime.seen = Object.fromEntries(items.map((item) => [item, { dimension: "overworld", x: 5, z: 5 }]));
    await runtime.protectPlot({ kind: "home", centre: HOME_DOOR, label: "home", reason: "Keep my home.", small: true, owner: "Ayla" });
  }
  if (scene.failedShutIn === true) {
    runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "cobblestone", count: 2 }] };
    bot.agent["failedSteps"].remember({ text: "night has fallen", requester: null, purpose: null }, "shut yourself in your small home until day", stepKey({ skill: "dig_shelter", home: true }), "could not walk into my small home", null, null, { inWindow: true, nightRule: true });
  }
  bot.planner.reply({ objective: "rest a while" });
  await goalCall(clock, bot.planner, 2);
  return bot.planner.requests[1]?.[1]?.content ?? "";
}

/** Where `words` stand in the prompt; failing when they do not. */
const at = (prompt: string, words: string): number => {
  const found = prompt.indexOf(words);
  assert.ok(found >= 0, `${words} is not in:\n${prompt}`);
  return found;
};

const NO_DOOR = "your small home has no door: ";
const TRADE_IRON = "trade for 3 iron_ingot";
const HOUSE = "you can build your normal house beside your land";

interface Row {
  readonly name: string;
  readonly scene: Scene;
  readonly says?: readonly string[];
  /** Each pair is said, the first one before the second. */
  readonly before?: readonly (readonly [string, string])[];
  readonly never?: RegExp;
}

const ROWS: readonly Row[] = [
  // By day the weapon (0.77) is said before the home's door (0.75): spec 2026-12-24-small-homes D5.
  { name: "with no weapon by day the need is said as basic, before the home, and no trade line stands beside it", scene: { combat: UNARMED }, says: ["Basics you still lack: a weapon"], before: [["no weapon: ", NO_DOOR]], never: /trade for /u },
  // No block carried: the door line says what shutting the doorway tonight still takes.
  { name: "with no weapon at night the weapon is said before the home", scene: { combat: UNARMED, clock: NIGHT }, says: ["; tonight you need 2 more blocks to close it"], before: [["no weapon: ", NO_DOOR]], never: /trade for /u },
  { name: "after a shut-in that failed tonight the door line names the plain dig too", scene: { combat: ARMED, clock: NIGHT, failedShutIn: true }, says: ['closes it (it failed earlier tonight: {"skill":"dig_shelter"} digs in instead)'] },
  { name: "with armour carried and not worn it is said before the home, and no trade line beside it", scene: { combat: ARMED, armour: UNWORN }, before: [["you carry iron_helmet and wear nothing on head", NO_DOOR]], never: /trade for |no weapon: /u },
  // The trade line offers the door the home line sends get_items for, with why: two ways to one thing.
  { name: "armed, the home line and the trade line are both said, the home first", scene: { combat: ARMED }, says: ["1 oak_door (you know no place for it): ask Theo"], before: [[NO_DOOR, TRADE_IRON]], never: /no weapon: /u },
  { name: "a real house offered with no weapon: the house and the weapon are said, no trade line", scene: { combat: UNARMED, signed: true }, says: [HOUSE, "no weapon: "], never: /trade for |your small home has no (door|sign)/u },
  { name: "a real house offered to an armed bot: the house and the trade line are both said", scene: { combat: ARMED, signed: true }, says: [HOUSE, TRADE_IRON] },
];

for (const row of ROWS) {
  test(row.name, onClock(async (clock, t) => {
    const prompt = await goalPrompt(t, clock, row.scene);
    for (const words of row.says ?? []) at(prompt, words);
    for (const [first, second] of row.before ?? []) assert.ok(at(prompt, first) < at(prompt, second), `${first} comes before ${second}:\n${prompt}`);
    if (row.never !== undefined) assert.doesNotMatch(prompt, row.never);
  }));
}
