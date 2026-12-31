// The guard of the steering-text fix (plan 2026-12-27-fix-steering-text, Task 5): a model's or a player's text, printed by a
// prompt builder or a step detail, cannot start a line or end the quote we put around it (`said-text.ts`).
// Each case fills the field of one builder with `zz"zz\nzz` and reads what the builder prints, made by the real writers
// where a record is needed (`fallbackGist`, `openRequest`, `answerRequest`, `withSaid`, `withScoreEvent`).
// Left raw on purpose: the speaker and player names of chat lines (`Steve`, `Theo`) and the composed `activity` and `lately`
// facts (their writers quote them). `beside` of a farm step line is printed bare by design: its case asserts one line only.
// A text is caught only when a case fills its field: a new model or player text field needs a new case.
import assert from "node:assert/strict";
import test from "node:test";
import { advanceUntil } from "../../src/test-support/buried-body.ts";
import { createFakeClock, type FakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, type Step } from "./actions.ts";
import { Body, INSTANT_TYPING } from "./body.ts";
import { describeConversation } from "./chat-addressing.ts";
import { ConversationBudget, fallbackGist } from "./conversation/budget.ts";
import { ConversationController } from "./conversation/controller.ts";
import { conversationBlock, describeGist, describeOpening } from "./conversation/prompts.ts";
import { socialise } from "./conversation/socialise.ts";
import { farmPlot } from "./farming/plot.ts";
import { chooseSite } from "./farming/site.ts";
import { type Nearby, type PastTalk } from "./mind-talk.ts";
import { type ChatInput, type ChatLine, type ConversationFacts, type GistInput, type OpeningInput } from "./mind.ts";
import { consentRefusal, type ConsentInput, LetGoTally } from "./order-consent.ts";
import { type PlotWish, findPlot } from "./land/places.ts";
import { type Persona, personaSchema } from "./persona.ts";
import { historyPart, situationParts } from "./prompt-parts.ts";
import { type Position } from "./runtime-client.ts";
import { type ProtectedArea } from "./runtime-regions.ts";
import { type SignClaimFact } from "./runtime-signs.ts";
import { answerRequest, openRequest, requestLines } from "./relations/requests.ts";
import { describeRelation, newRelation, withSaid } from "./relations/record.ts";
import { scoringOf, withScoreEvent } from "./relations/score.ts";
import { badSwapNote, type SwapJudgement } from "./relations/prompts.ts";
import { type TradeHintInput, tradeHint } from "./relations/trade-hint.ts";
import { TradeAsks } from "./relations/trading.ts";
import { type Relation } from "./relations/types.ts";
import { runStep } from "./skills.ts";
import { areaNamed, describeOverlaps } from "./skills/protected-areas.ts";
import { contextFor } from "./skills/skill-fixtures.test.ts";
import { builtHome, failed, NORMAL } from "./skills/small-home-fixtures.test.ts";
import { fresh } from "./skills/unfinished-note-fixtures.test.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, scriptedMind, testPersona, testScoring } from "./testing.ts";

/** A model's or a player's text: a quote, a line break, and a quote never closed. */
const ZZ = 'zz"zz\nzz';
const MIN = 60_000;
const t0 = 10_000_000;
const ORIGIN: Position = { x: 0, y: 64, z: 0 };
const PEN: Position = { x: 0, y: 64, z: 14 };
const BOX = { min: ORIGIN, max: { x: 1, y: 65, z: 1 } };

/** A JSON string literal as the prompts print one. */
const LITERAL = /"(?:\\.|[^"\\\n])*"/gu;

/**
 * The printed text must show the field, and after its JSON string literals are taken out no line starts with the raw text
 * and no unmatched quote follows it on its line: the text cannot end a quote we put around it.
 */
function assertNoRawText(printed: string, label: string): void {
  assert.match(printed, /zz/u, `${label}: the field is not printed at all:\n${printed}`);
  // Outside a JSON string literal the raw text is nowhere: two quoted fields on one line pair their quotes, so the line checks below alone miss it.
  assert.doesNotMatch(printed.replace(LITERAL, "Q"), /zz/u, `${label}: the raw text is printed outside a JSON string:\n${printed}`);
  for (const line of printed.replace(LITERAL, "Q").split("\n")) {
    assert.doesNotMatch(line, /^zz/u, `${label}: a line starts with the raw text:\n${printed}`);
    assert.doesNotMatch(line, /zz[^\n]*"/u, `${label}: an unmatched quote follows the raw text:\n${printed}`);
  }
}

const area = (regionId: number, owner: string, label: string, box = BOX): ProtectedArea => ({ regionId, owner, label, min: box.min, max: box.max });

function facts(overrides: Partial<ConversationFacts> = {}): ConversationFacts {
  return { kind: "chance", others: ["Theo"], opener: "Ayla", topic: "the mine", planned: "short", lines: 2, minutes: 1, iAmOpener: true, sayGoodbye: false, lastGists: [], ...overrides };
}

test("describeOpening: a failed objective and its reason are quoted on one line", () => {
  const input: OpeningInput = {
    persona: testPersona(), kind: "social", near: [{ username: "Theo", distance: null, lastTalk: null }], activity: "idle", lately: [],
    lastFailed: { objective: ZZ, reason: ZZ }, calling: false,
  };
  assertNoRawText(describeOpening(input), "describeOpening");
});

test("describeOpening: the last talk with a partner, its topic and its gist, are quoted on one line", () => {
  const lastTalk: PastTalk = { with: ["Ayla"], topic: ZZ, gist: ZZ, minutesAgo: 2 };
  const near: Nearby[] = [{ username: "Theo", distance: null, lastTalk }];
  const input: OpeningInput = { persona: testPersona(), kind: "social", near, activity: "idle", lately: [], lastFailed: null, calling: false };
  assertNoRawText(describeOpening(input), "describeOpening last talk");
});

test("conversationBlock: the topic and a past talk's gist, made by fallbackGist, are quoted on one line", () => {
  // The gist of a talk whose last line is the model's text: the writer keeps it on one line, unquoted; the block quotes it.
  const gist = fallbackGist("", [{ speaker: "Mira", text: ZZ }], ["Mira"]);
  const lastGists: PastTalk[] = [{ with: ["Mira"], topic: ZZ, gist, minutesAgo: 1 }];
  assertNoRawText(conversationBlock(facts({ topic: ZZ, iAmOpener: false, opener: "Theo", lastGists })), "conversationBlock");
});

test("describeGist: the topic of the talk is quoted on one line", () => {
  const input: GistInput = { persona: testPersona(), others: ["Theo"], topic: ZZ, lines: [{ speaker: "Theo", text: ZZ }] };
  assertNoRawText(describeGist(input), "describeGist");
});

test("describeRelation: a nudge's reason and a said item of a record made by withScoreEvent and withSaid are quoted on one line", () => {
  const scoring = testScoring();
  const record = withScoreEvent(withSaid(newRelation("Theo", t0, 0), [ZZ], [], t0), { kind: "nudge", nudge: 1, why: ZZ }, t0, scoring);
  assertNoRawText(describeRelation(record, "Theo", t0 + MIN, scoring), "describeRelation");
});

test("describeRelation: a refused request's ledger line, made by answerRequest, quotes the asked text on one line", () => {
  const scoring = testScoring();
  const answered = answerRequest(openRequest(newRelation("Theo", t0, 0), ZZ, t0, true), 1, "refused", t0 + MIN, scoring);
  assertNoRawText(describeRelation(answered, "Theo", t0 + 2 * MIN, scoring), "describeRelation after answerRequest");
});

test("requestLines: an open request's asked text, made by openRequest, is quoted on one line", () => {
  const record: Relation = openRequest(newRelation("Theo", t0, 0), ZZ, t0, true);
  assertNoRawText(requestLines(record, "Theo", t0 + MIN).join("\n"), "requestLines");
});

test("situationParts: an own area, a peer's area and a sign claim, their labels and owners, are quoted on one line", () => {
  const snapshot = new FakeRuntime().snapshot;
  const areas: ProtectedArea[] = [area(1, "Ayla", ZZ), { ...area(2, ZZ, ZZ, { min: { x: 4, y: 64, z: 0 }, max: { x: 5, y: 65, z: 1 } }), holder: ZZ }];
  const claim: SignClaimFact = {
    owner: ZZ, kind: "area", pending: false, dimension: snapshot.dimension, min: { x: 8, y: 64, z: 0 }, max: { x: 9, y: 65, z: 1 },
    sign: { x: 8, y: 65, z: 0 }, lines: [ZZ, ZZ, "", ""],
  };
  const text = situationParts(snapshot, "idle", [], { areas, self: "Ayla", claims: [claim] }, []).map((part) => part.render(0)).join("\n");
  assertNoRawText(text, "situationParts");
});

test("historyPart: a line's partner names and text are quoted on one line", () => {
  const history: ChatLine[] = [{ speaker: "Steve", text: ZZ, to: [ZZ] }];
  assertNoRawText(historyPart(history).render(0), "historyPart");
});

test("describeConversation: the partners a line names are quoted on one line", () => {
  const input: ChatInput = {
    persona: testPersona(),
    message: { username: "Steve", channel: "chat", message: ZZ, addressed: false },
    history: [{ speaker: "Steve", text: "Bob, wood?", to: [ZZ], at: 999_000 }],
    snapshot: new FakeRuntime().snapshot,
    activity: "idle",
    places: [],
    areas: [],
  };
  assertNoRawText(describeConversation(input, 1_000_000), "describeConversation");
});

test("describeConversation: a message that calls the bot by a name quotes the name on one line", () => {
  const input: ChatInput = {
    persona: testPersona(),
    message: { username: "Steve", channel: "chat", message: `${ZZ}, come`, addressed: true },
    history: [{ speaker: "Steve", text: "hi", to: [ZZ], at: 999_000 }],
    snapshot: new FakeRuntime().snapshot,
    activity: "idle",
    places: [],
    areas: [],
  };
  assertNoRawText(describeConversation(input, 1_000_000), "describeConversation calls by name");
});

test("describeStep: a protect_area step's label and player are quoted on one line", () => {
  const step: Step = { skill: "protect_area", player: ZZ, label: ZZ };
  assertNoRawText(describeStep(step), "describeStep protect_area");
});

test("describeStep: a farm step's beside prints bare by design, on one line only", () => {
  const step: Step = { skill: "farm", crop: "wheat_seeds", size: 5, beside: ZZ, side: "east" };
  assert.equal(describeStep(step).split("\n").length, 1, describeStep(step));
  assert.match(describeStep(step), /beside zz"zz zz/u, describeStep(step));
});

test("areaNamed: an area's label and owner are quoted on one line", () => {
  assertNoRawText(areaNamed(area(4, ZZ, ZZ), "Ayla"), "areaNamed");
});

test("describeOverlaps: an overlapped area's label and owner, and another bot's area with its holder, are quoted on one line", () => {
  const context = contextFor(new FakeRuntime(), { self: "Ayla" });
  // The peer area reaches `peerAreaWords` through `describeArea`: its "of another bot" words are in the same text.
  assertNoRawText(describeOverlaps(context, [area(4, ZZ, ZZ), { ...area(1, ZZ, ZZ), holder: ZZ }]), "describeOverlaps");
});

// --- Orders and consent. The persona helper is the one of `order-consent.test.ts`.

function persona(authority: readonly string[]): Persona {
  return personaSchema.parse({ id: "ayla", username: "Ayla", displayName: "Ayla", stance: "companion", description: "d", voice: "v", authority });
}

test("consentRefusal: a release of another owner's area, with its label, quotes the label on one line", () => {
  const input: ConsentInput = {
    persona: persona(["Server", "*"]), otherAgents: [], objective: { text: "do it", requester: "Mia", purpose: null }, step: { skill: "release_area", area: 4 },
    score: 59, inventory: [{ name: "oak_log", count: 40 }], gained: () => 0, areas: [area(4, ZZ, ZZ)], tally: new LetGoTally(), now: 0,
  };
  assertNoRawText(consentRefusal(input) ?? "", "consentRefusal");
});

test("chooseSite: a farm's keep-off refusal names an overlapped area's label and owner, quoted on one line", async () => {
  const huge = { ...area(11, ZZ, ZZ, { min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 } }), holder: ZZ };
  const found = await chooseSite(new FakeRuntime(), farmPlot({ x: 0, y: 63, z: 4 }, 5), undefined, [huge]);
  assert.ok("refusal" in found, "the farm plot under a protected area is refused");
  assertNoRawText(found.refusal, "farm keep-off refusal");
});

test("protect_area skill: its answer quotes the step's label on one line", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, players: [{ username: "Tom", position: { x: 10.5, y: 64, z: -3.5 } }] };
  const result = await runStep({ skill: "protect_area", player: "Tom", label: ZZ }, contextFor(runtime, { self: "Ayla" }));
  assert.equal(result.status, "done", result.status === "stopped" ? "stopped" : "not done");
  assertNoRawText(result.detail, "protect_area answer");
});

test("build-house: the refusal of a site over the bot's own small home quotes that home's label on one line", async () => {
  const { runtime, context } = await builtHome();
  const door = { x: 12, y: 64, z: 2 };
  context.remember?.({ name: "House", detail: "", own: true, house: { template: "medieval-small", family: "europe", door, facing: "north", materials: {}, dimension: "overworld" } });
  runtime.areas.push({ regionId: 90, label: ZZ, owner: "Ayla", min: { x: 7, y: 63, z: 2 }, max: { x: 17, y: 72, z: 12 } });
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL_HOUSE };
  const refusal = failed(await runStep({ ...NORMAL, x: 6, y: 64, z: 2 }, fresh(context)));
  assert.match(refusal, /\(yours: the house you built there\)/u);
  assertNoRawText(refusal, "build-house yours");
});

test("badSwapNote: both sides of a judged bad swap are quoted as JSON on one line", () => {
  const judged: SwapJudgement = { handOver: ZZ, receive: ZZ, verdict: "bad" };
  assertNoRawText(badSwapNote({ give: [{ item: "bread", count: 2 }], get: [{ item: "emerald", count: 1 }] }, judged), "badSwapNote");
});

test("tradeHint: an acquaintance's said item, made by withSaid, is quoted in the hint on one line", () => {
  const NOW = Date.parse("2026-12-24T12:00:00Z");
  const scoring = scoringOf(testPersona().settings.relations);
  const cleo: Relation = { ...withSaid(newRelation("Cleo", NOW, 0), [ZZ], [], NOW), talkedAt: NOW - 3 * MIN };
  const snapshot = { ...new FakeRuntime().snapshot, players: [{ username: "Cleo", position: null }], inventory: [{ name: "bread", count: 10 }] };
  const input: TradeHintInput = {
    records: [cleo], snapshot, wants: [{ item: "iron_ingot", count: 3, reason: "you could not get it" }], asks: new TradeAsks(), isBot: () => true,
    now: 0, wallNow: NOW, scoring, forgetMinutes: 60, bill: [], owed: [],
  };
  const hint = tradeHint(input);
  assert.ok(hint !== undefined, "the hint names Cleo");
  assertNoRawText(hint.ask.map((bot) => bot.has).join("\n"), "tradeHint");
});

test("findPlot: a farm wish beside a place the bot does not have quotes it in the refusal on one line", async () => {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: ORIGIN, pens: [PEN] });
  const wish: PlotWish = { beside: ZZ };
  const first = async (spots: readonly Position[]) => ({ centre: spots[0]! });
  // The seeded land is the one of `places-farm.test.ts`: its areas are owned by "self", so the bot is "self".
  const context = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self" };
  const result = await findPlot(context, "farm", wish, first);
  assert.ok("refused" in result, "a wish naming no place of the bot's is refused");
  assertNoRawText(result.refused, "findPlot refusal");
});

// --- The talk routine: `socialise` prints a talk's gist in its detail. The rig is the one of `socialise.test.ts`: the same
// scripted mind and a fake clock; the test ends the talk and runs the routine again, so it answers from the record.

const OPEN = { open: true, to: ["Theo"], topic: "the mine", length: "medium", say: "Theo! Got a minute?" };
const limits = { openingDistance: 16, talkRange: 64, maxMinutes: 6 };
function talkRig(fake: FakeClock) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Theo", position: { x: 30, y: 64, z: 0 } }] };
  runtime.durations.navigate = 5;
  const { chat, mind } = scriptedMind();
  const time = (): number => fake.now();
  // Free for the opening call; once a talk runs the queue is "full", so its end takes the model's gist (`{ gist: ZZ }` below) as the detail's gist.
  const budget = new ConversationBudget(2);
  const talks: ConversationController = new ConversationController({
    self: "Ayla", persona: testPersona(), mind, budget, modelFree: () => talks.current === null, talkRange: limits.talkRange, localized: true,
    isAgent: () => false, random: () => 0, now: time, wallNow: time, speak: async () => undefined, journal: () => undefined,
    memorize: () => undefined, log: () => undefined, history: () => [], waitingFrom: () => false,
  });
  const controller = new AbortController();
  // No `clock` argument: as in `socialise.test.ts`, the routine reads the installed fake clock; a sleep-only clock never ends a talk.
  const run = (signal: AbortSignal = controller.signal) => socialise({
    runtime, signal, partner: "Theo", talks,
    context: { runtime, body: new Body(runtime, () => undefined, INSTANT_TYPING), signal: controller.signal, self: "Ayla" },
    openFacts: { activity: "idle", lately: [], lastFailed: null }, limits, since: 0,
  });
  return { chat, talks, run, controller };
}

test("socialise: a talk's gist, the model's text, is quoted in the talked-with detail on one line", async () => {
  const fake = createFakeClock({ mode: "mocked" });
  using _timers = fake.install();
  const t = talkRig(fake);
  t.chat.reply(OPEN, { gist: ZZ }, OPEN);
  const first = t.run();
  await advanceUntil(fake, () => t.talks.current !== null, 2_000);
  assert.ok(t.talks.current !== null, "the talk never started within 2 000 ms of clock");
  t.talks.end("out_of_range");
  t.controller.abort();
  await fake.settle(first, 5_000);
  await fake.settle(t.talks.finished(), 5_000);
  const again = await fake.settle(t.run(new AbortController().signal), 5_000);
  assert.equal(again.status, "done", again.status === "stopped" ? "stopped" : "not done");
  assertNoRawText(again.detail, "socialise talked");
});
