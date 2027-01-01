import assert from "node:assert/strict";
import test from "node:test";
import { chatSystemPrompt } from "../llm-mind.ts";
import { FakeRuntime, testPersona, testScoring } from "../testing.ts";
import { SIGN_LINE_MAX } from "#src/actions/place-sign/contract.ts";
import { chestLines, chestReplyFields } from "./chest-chat-lines.ts";
import { askAnswerPrompt, badSwapNote, describeAsk, type OfferHold, offerGiver, offerLine, openingRelationLines, parseGistPartners, parseTrade, relationReplyFields, relationsBlock, type SwapJudgement, tooFarLine, tradeGiver, tradeInstructions } from "./prompts.ts";
import { newRelation, withSaid } from "./record.ts";

const good = { action: "propose", give: [{ item: "oak_log", count: 5 }], get: [{ item: "bread", count: 3 }], first: "me" };

test("askAnswerPrompt counts the chests near as carried, and with one chest line stays within today's length", () => {
  const prompt = askAnswerPrompt("PERSONA");
  assert.match(prompt, /Someone asks everyone for a trade\. Answer yes only if you want this trade; otherwise you say nothing\./u);
  assert.match(prompt, /You cannot hand over what you neither carry nor have in your chests near\./u);
  assert.doesNotMatch(prompt, /says who hands over first/u);
  // Today's length for this persona: 562 characters.
  assert.ok(prompt.length + "In your own chests near: 1 iron_ingot.".length <= 562, `${prompt.length} characters`);
});

test("describeAsk says what the bot holds in its chests near, after its inventory", () => {
  const text = describeAsk({ asker: "Ayla", want: ["iron_ingot"], offer: [], bag: [{ name: "bread", count: 1 }], stored: [{ x: 3, y: 64, z: 0, blockName: "chest", item: "iron_ingot", count: 5, distance: 3 }], lacks: [], opinion: "", where: "Ayla is 3 blocks away." });
  assert.ok(text.includes("Inventory: 1 bread.\nIn your own chests near: 5 iron_ingot."), text);
});

test("parseTrade reads each action", () => {
  for (const action of ["propose", "accept", "decline", "cancel"]) {
    assert.equal(parseTrade({ ...good, action })?.action, action);
  }
  assert.deepEqual(parseTrade(good), { action: "propose", give: [{ item: "oak_log", count: 5 }], get: [{ item: "bread", count: 3 }], first: "me" });
  assert.deepEqual(parseTrade({ action: "propose", give: [{ item: "bread", count: 1 }], first: "them" })?.get, [], "a gift has no get");
  assert.equal(parseTrade({ action: "decline", first: undefined })?.action, "decline", "a refusal needs no sides");
});

test("parseTrade: absent or malformed is no trade", () => {
  const entry = { item: "oak_log", count: 1 };
  assert.equal(parseTrade(undefined), null);
  assert.equal(parseTrade(null), null);
  assert.equal(parseTrade("trade"), null);
  assert.equal(parseTrade({ ...good, give: [{ item: "oak_log", count: 0 }] }), null);
  assert.equal(parseTrade({ ...good, give: [{ item: "oak_log", count: 65 }] }), null);
  assert.equal(parseTrade({ ...good, give: [{ item: "oak_log", count: 1.5 }] }), null);
  assert.equal(parseTrade({ ...good, give: Array(5).fill(entry) }), null);
  assert.equal(parseTrade({ ...good, action: "swap" }), null);
  assert.equal(parseTrade({ action: "propose", give: good.give, get: good.get }), null, "first is missing");
  assert.equal(parseTrade({ action: "propose", give: [], get: [], first: "me" }), null, "a proposal with nothing in it");
});

test("relationsBlock lists each partner and what the objective lacks", () => {
  const text = relationsBlock(["You and Theo: friend (+2).", "You have not dealt with Ayla before."], ["iron_ingot x3"]);
  assert.match(text, /You and Theo/u);
  assert.match(text, /Your current objective lacks: iron_ingot x3/u);
  assert.doesNotMatch(relationsBlock(["x"], []), /lacks/u);
  assert.equal(relationsBlock([], []), "");
});

test("relationsBlock tells how feelings show, in the character's own measure", () => {
  const text = relationsBlock(["You and Theo: 45, you like Theo."], []);
  assert.ok(text.startsWith("Your relations:\nHow you feel about someone shows in how you talk to them and in what you do for them; how much is yours, from your traits.\nYou and Theo"), text);
});

test("no threshold in the prompt", () => {
  const prompt = chatSystemPrompt(testPersona({ preferences: { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" } }), true, undefined, false, { tradeOn: true });
  const text = `${prompt}\n${relationsBlock(["You and Theo: 45, you like Theo."], [])}`;
  assert.doesNotMatch(text, /score[^.\n]*-?(60|20)\b|-?(60|20)\b[^.\n]*score/iu);
  assert.doesNotMatch(text, /\b(enemy|dislike|friend)\b[^.\n]*\b(at|below|above|under|over) -?\d+/iu);
});

test("tradeInstructions give the tools and no rule on whom to trust", () => {
  const text = tradeInstructions();
  assert.match(text, /refuse/u);
  assert.match(text, /ask .*back/u);
  assert.match(text, /give first/u);
  assert.match(text, /gift/u);
  assert.doesNotMatch(text, /(always|never)[^.\n]*trust|trust[^.\n]*(always|never)/iu);
});

test("tradeInstructions say that agreeing to an offer heard in a line is accept, with the terms from my side", () => {
  const text = tradeInstructions();
  assert.match(text, /agree[^.\n]*offer[^.\n]*(heard|line)[^.\n]*"accept"/iu);
  assert.match(text, /"give"[^.\n]*what they ask of you[^.\n]*"get"[^.\n]*what they offer/iu);
  assert.match(text, /"propose"[^.\n]*(only|your own)[^.\n]*counter/iu);
  assert.doesNotMatch(text, /answers a "propose" you heard/u, "the model hears chat lines, never a propose");
});

test("tradeInstructions say that a spoken yes to my unanswered proposal is accept, and an agreed trade needs none", () => {
  const text = tradeInstructions();
  assert.match(text, /agrees in words to a proposal of yours that your "Open:" line shows with no answer yet, answer "accept"/u);
  assert.match(text, /"give" is what you offered, "get" what you asked for; a trade already agreed needs no new "accept"/u);
});

test("parseGistPartners keeps good entries and drops bad ones", () => {
  const parsed = parseGistPartners([
    { name: "Theo", nudge: 2.5, why: "paid back", has: ["iron_ingot"], needs: ["white_wool"] },
    { name: "Bruno" },
    { feeling: 1 },
    "nobody",
    { name: "Ayla", nudge: "high", has: "bread" },
    { name: "Cleo", nudge: 0 },
  ]);
  assert.deepEqual(parsed, [
    { name: "Theo", nudge: { value: 2.5, why: "paid back" }, has: ["iron_ingot"], needs: ["white_wool"] },
    { name: "Bruno", nudge: null, has: [], needs: [] },
    { name: "Ayla", nudge: null, has: [], needs: [] },
    { name: "Cleo", nudge: { value: 0, why: "the conversation" }, has: [], needs: [] },
  ]);
  assert.deepEqual(parseGistPartners(undefined), []);
  assert.deepEqual(parseGistPartners({ name: "Theo" }), []);
});

test("openingRelationLines tells what a partner said it has that the objective lacks", () => {
  const theo = withSaid(newRelation("Theo", 0, 0), ["iron_ingot"], [], 0);
  const lines = openingRelationLines([{ partner: "Theo", relation: theo }, { partner: "Ayla", relation: null }], ["iron_ingot"], 60_000, testScoring());
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /Theo said 1 min ago they have iron_ingot/u);
  assert.match(lines[0] ?? "", /You lack iron_ingot/u);
  assert.match(lines[1] ?? "", /not dealt with Ayla/u);
});

test("openingRelationLines: a said item the game has no id for is quoted in 'You lack'", () => {
  const theo = withSaid(newRelation("Theo", 0, 0), ["deep-vein riches"], [], 0);
  const [line] = openingRelationLines([{ partner: "Theo", relation: theo }], ["deep-vein riches"], 60_000, testScoring());
  assert.ok((line ?? "").endsWith(' You lack "deep-vein riches".'), line);
});


test("F10 tooFarLine tells a partner out of reach cannot be gone to, with the distance or 'out of sight'", () => {
  assert.equal(tooFarLine("Theo", 200), "Theo is too far away to trade with (200 blocks away): do not offer to go to them; they can come to you.");
  assert.equal(tooFarLine("Theo", null), "Theo is too far away to trade with (out of sight): do not offer to go to them; they can come to you.");
});

test("tradeInstructions say that a gift taken is an accept of nothing for it, the giver first, and no work", () => {
  assert.match(tradeInstructions(), /Taking a gift[^.]*route "talk"[^.]*"accept"[^.]*"give": \[\][^.]*"first": "them"/u);
});

test("tradeInstructions forbids claiming a hand-over", () => {
  assert.match(tradeInstructions(), /never say you gave, dropped or handed over items unless your "Open:" line says you gave them/u);
});

test("tradeInstructions says an accept hands nothing over yet", () => {
  const text = tradeInstructions();
  assert.match(text, /accepts or proposes[^.\n]*nothing is handed over yet/u);
  assert.match(text, /gives first hands over after your line[^.\n]*by itself/u);
  assert.match(text, /say what will happen, not that it happened/u);
});

const tradingOn = { relations: { block: "", tradeOn: true, requests: ["1. bread (asked 2 min ago)"] } };
const rawReply = { trade: { action: "decline" }, asks_of: ["Theo"], asks_what: "bread", my_request: { n: 1, answer: "agreed" } };

test("relationReplyFields reads the trade, the ask and the answered request when the trade field was offered", () => {
  assert.deepEqual(relationReplyFields(tradingOn, rawReply), {
    trade: { action: "decline", give: [], get: [], first: "me" },
    asksOf: ["Theo"],
    asksWhat: "bread",
    myRequest: { n: 1, answer: "agreed" },
  });
});

test("a trade \"with\" another player of the game is an errand of an order, never a trade with the speaker", () => {
  const players = [{ username: "Steve", position: null }, { username: "Theo", position: null }];
  const input = { ...tradingOn, message: { username: "Steve", channel: "chat" as const, message: "", addressed: true }, persona: testPersona(), snapshot: { ...new FakeRuntime().snapshot, players } };
  const sides = { give: [{ item: "oak_log", count: 8 }], get: [{ item: "iron_ingot", count: 2 }], first: "me" as const };
  const read = (partner: string, route: string, trade: Record<string, unknown> = {}) => relationReplyFields(input, { route, trade: { action: "propose", ...sides, with: partner, ...trade } });
  assert.deepEqual(read("theo", "act"), { errand: { partner: "Theo", ...sides } });
  assert.deepEqual(read("Theo", "later"), { errand: { partner: "Theo", ...sides } });
  assert.deepEqual(read("Theo", "talk"), {}, "only talked about: nobody's trade");
  assert.deepEqual(read("Theo", "act", { get: [] }), {}, "a gift is a plain order");
  assert.deepEqual(read("Theo", "act", { action: "accept" }), {});
  assert.deepEqual(read("Thoe", "act"), {}, "nobody of that name is here: not the speaker's trade either");
  for (const own of ["Steve", "STEVE", "Ayla", ""]) assert.deepEqual(read(own, "act"), { trade: { action: "propose", ...sides } }, own);
});

test("relationReplyFields reads no request answer when no request was shown, and drops malformed fields", () => {
  assert.deepEqual(relationReplyFields({ relations: { block: "", tradeOn: true } }, { ...rawReply, trade: "nonsense" }), { asksOf: ["Theo"], asksWhat: "bread" });
});

test("relationReplyFields reads nothing when the trade field was not offered (relations off, or on without trading)", () => {
  assert.deepEqual(relationReplyFields({}, rawReply), {});
  assert.deepEqual(relationReplyFields({ relations: { block: "", tradeOn: false } }, rawReply), {});
});

const askedChest ={ asked: { list: [{ item: "bread", count: 3 }], held: [{ item: "bread", count: 10 }] } };
const grantChest = { lentOpen: { list: [{ item: "bread", count: 2 }] } };

test("chestLines says the ask and what the chests hold (none of it when they hold none), a grant and its stop, both one per line; nothing without facts", () => {
  assert.equal(chestLines("Ayla", undefined), "");
  assert.equal(chestLines("Ayla", {}), "");
  const asked = chestLines("Ayla", askedChest);
  assert.match(asked, /^"Ayla" asks you for 3 bread; your chests hold 10 bread\. /u);
  assert.match(asked, /"lend": "yes"/u);
  assert.match(asked, /"lend": "no"/u);
  assert.doesNotMatch(asked, /"stop"/u);
  assert.match(chestLines("Ayla", { asked: { list: askedChest.asked.list, held: [] } }), /your chests hold none of it\. /u);
  const grant = chestLines("Ayla", grantChest);
  assert.match(grant, /^You lent "Ayla" 2 bread from your chests/u);
  assert.match(grant, /"lend": "stop" takes the grant back/u);
  assert.doesNotMatch(grant, /"yes"/u);
  const both = chestLines("Ayla", { ...askedChest, ...grantChest }).split("\n");
  assert.equal(both.length, 2);
  assert.match(both[0] ?? "", /asks you for/u);
  assert.match(both[1] ?? "", /You lent/u);
});

test("chestLines quotes the name, cut to the sign line length, and escapes quote marks and line breaks", () => {
  assert.ok(chestLines("x".repeat(SIGN_LINE_MAX + 20), askedChest).startsWith(`"${"x".repeat(SIGN_LINE_MAX)}" asks you`));
  const name = 'A"y\nla';
  assert.ok(chestLines(name, askedChest).startsWith(`${JSON.stringify(name)} asks you`));
});

const bread = [{ item: "bread", count: 3 }];
const dirt = [{ item: "dirt", count: 2 }];

test("chestLines says my ask to a player and what they lend or let me put, each with its \"lent\" answers; nothing of \"lend\" (spec D10)", () => {
  const asked = chestLines("Theo", { iAsked: { list: bread } });
  assert.match(asked, /^You asked "Theo" for 3 bread from their chests\. /u);
  assert.match(asked, /"lent": "yes".*"lent": "no".*leave "lent" out/u);
  assert.match(chestLines("Theo", { iAsked: { list: dirt, put: true } }), /^You asked "Theo" to let you put 2 dirt in their chest\. /u);
  const taking = chestLines("Theo", { lentToMe: { list: bread } });
  assert.match(taking, /^"Theo" lends you 3 bread from their chests\. "lent": "stop" /u);
  assert.match(chestLines("Theo", { putToMe: { list: dirt } }), /^"Theo" lets you put 2 dirt in their chests\. "lent": "stop" /u);
  const both = chestLines("Theo", { lentToMe: { list: bread }, putToMe: { list: dirt } });
  assert.equal(both.split("\n").length, 1, "one stop ends both");
  assert.match(both, /^"Theo" lends you 3 bread from their chests and lets you put 2 dirt there\. "lent": "stop" /u);
  for (const text of [asked, taking, both]) assert.doesNotMatch(text, /"lend"/u);
  assert.doesNotMatch(taking, /"yes"/u);
});

test("chestReplyFields reads \"lent\" yes or no only with my ask shown, stop only with their leave open, and never from the other side's facts", () => {
  const mine = { iAsked: { list: bread } };
  const theirs = { lentToMe: { list: bread } };
  assert.deepEqual(chestReplyFields({ chest: mine }, { lent: "yes" }), { lent: "yes" });
  assert.deepEqual(chestReplyFields({ chest: mine }, { lent: "no" }), { lent: "no" });
  assert.deepEqual(chestReplyFields({ chest: mine }, { lent: "stop" }), {}, "nothing is lent yet");
  assert.deepEqual(chestReplyFields({ chest: theirs }, { lent: "stop" }), { lent: "stop" });
  assert.deepEqual(chestReplyFields({ chest: { putToMe: { list: dirt } } }, { lent: "stop" }), { lent: "stop" });
  assert.deepEqual(chestReplyFields({ chest: theirs }, { lent: "yes" }), {}, "no ask of mine is shown");
  assert.deepEqual(chestReplyFields({}, { lent: "yes" }), {}, "a third player's line shows no ask");
  assert.deepEqual(chestReplyFields({ chest: askedChest }, { lent: "yes" }), {}, "an ask to me is answered by lend");
  assert.deepEqual(chestReplyFields({ chest: mine }, { lend: "yes" }), {}, "an ask of mine is not answered by lend");
  assert.deepEqual(chestReplyFields({ chest: mine }, { lent: "maybe" }), {});
  assert.deepEqual(chestReplyFields({ chest: mine }, { lent: true }), {});
});

test("chestReplyFields reads yes or no only with an ask shown, stop only with a grant open, and drops lend with no facts or a malformed one", () => {
  assert.deepEqual(chestReplyFields({ chest: askedChest }, { lend: "yes" }), { lend: "yes" });
  assert.deepEqual(chestReplyFields({ chest: askedChest }, { lend: "no" }), { lend: "no" });
  assert.deepEqual(chestReplyFields({ chest: askedChest }, { lend: "stop" }), {}, "no grant is open");
  assert.deepEqual(chestReplyFields({ chest: grantChest }, { lend: "stop" }), { lend: "stop" });
  assert.deepEqual(chestReplyFields({ chest: grantChest }, { lend: "yes" }), {}, "no ask is shown");
  assert.deepEqual(chestReplyFields({}, { lend: "yes" }), {}, "lend is dropped with no facts");
  assert.deepEqual(chestReplyFields({ chest: askedChest }, { lend: "maybe" }), {});
  assert.deepEqual(chestReplyFields({ chest: askedChest }, { lend: null }), {});
  assert.deepEqual(chestReplyFields({ chest: askedChest }, {}), {});
});

const offerFromBruno = { id: "Bruno-Ayla-1", proposer: "Bruno", partner: "Ayla", give: [{ item: "cooked_beef", count: 1 }], get: [{ item: "cobblestone", count: 10 }], first: "them" as const, postedAt: 1 };

/** What I hold of each item with nothing promised, held or given away: free is what I carry. */
const carrying = (bag: Record<string, number>) => (item: string): OfferHold => ({ bag: bag[item] ?? 0, given: 0, free: bag[item] ?? 0 });
/** What I hold of each item, as `holdsOf` gives it: the hold per item, zero for an item not listed. */
const holding = (holds: Record<string, OfferHold>) => (item: string): OfferHold => holds[item] ?? { bag: 0, given: 0, free: 0 };
/** One item's hold: what I carry, what is free of it now, and what I already gave the speaker. */
const hold = (bag: number, free: number, given = 0): OfferHold => ({ bag, given, free });
const ANSWER = 'Put your answer in "trade": accept, decline, or propose your own. A yes in words alone agrees nothing.';
const CANNOT_PAY = 'You cannot pay this now. Put your answer in "trade": decline, or propose your own. A yes in words alone agrees nothing.';
const offerText = (youGive: string, last: string, first = "you"): string => `Bruno has offered you a trade that waits for your answer: they give 1 cooked_beef, you give ${youGive}, ${first} first. ${last}`;

test("offerLine says what the speaker gives, what I give and who goes first", () => {
  assert.equal(offerLine("Bruno", offerFromBruno, carrying({ cobblestone: 12 })), offerText("10 cobblestone (you carry 12)", ANSWER));
  assert.equal(offerLine("Bruno", { ...offerFromBruno, first: "me" }, carrying({ cobblestone: 12 })), offerText("10 cobblestone (you carry 12)", ANSWER, "they"), "the proposer goes first when it says so");
});

test("offerLine says exactly enough as enough, and one short, none, or two items of which one is short, as not enough", () => {
  assert.equal(offerLine("Bruno", offerFromBruno, carrying({ cobblestone: 10 })), offerText("10 cobblestone (you carry 10)", ANSWER), "exactly enough");
  assert.equal(offerLine("Bruno", offerFromBruno, carrying({ cobblestone: 9 })), offerText("10 cobblestone (you carry 9, not enough)", CANNOT_PAY), "one short");
  assert.equal(offerLine("Bruno", offerFromBruno, carrying({})), offerText("10 cobblestone (you carry 0, not enough)", CANNOT_PAY), "none");
  const two = { ...offerFromBruno, get: [{ item: "bread", count: 2 }, { item: "cobblestone", count: 10 }] };
  assert.equal(offerLine("Bruno", two, carrying({ bread: 2, cobblestone: 3 })), offerText("2 bread (you carry 2), 10 cobblestone (you carry 3, not enough)", CANNOT_PAY), "two items, one short");
});

test("offerLine says how much of what I carry is free when some is promised or held, and the free count decides enough", () => {
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(25, 17) })), offerText("10 cobblestone (you carry 25, 17 of them free)", ANSWER), "enough, but not all free");
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(12, 4) })), offerText("10 cobblestone (you carry 12, 4 of them free, not enough)", CANNOT_PAY), "short of the count by the free part");
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(12, 10) })), offerText("10 cobblestone (you carry 12, 10 of them free)", ANSWER), "free exactly the count");
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(12, 9) })), offerText("10 cobblestone (you carry 12, 9 of them free, not enough)", CANNOT_PAY), "free one below the count");
});

test("offerLine says what I already gave the speaker when the free count is above what I carry", () => {
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(0, 10, 10) })), offerText("10 cobblestone (you carry 0, 10 already given)", ANSWER), "given counts as given, not as carried");
});

test("offerLine reads a free count below 0 as 0", () => {
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(3, -2) })), offerText("10 cobblestone (you carry 3, 0 of them free, not enough)", CANNOT_PAY), "promised more than I carry");
  assert.equal(offerLine("Bruno", offerFromBruno, holding({ cobblestone: hold(0, -2) })), offerText("10 cobblestone (you carry 0, not enough)", CANNOT_PAY), "nothing carried, promised more");
});

test("offerLine says nothing for a side with no entry", () => {
  assert.equal(offerLine("Bruno", { ...offerFromBruno, give: [] }, carrying({ cobblestone: 0 })), `Bruno has offered you a trade that waits for your answer: they give nothing, you give 10 cobblestone (you carry 0, not enough), you first. ${CANNOT_PAY}`, "a gift to them");
  assert.equal(offerLine("Bruno", { ...offerFromBruno, get: [] }, carrying({})), offerText("nothing", ANSWER, "they"), "a gift from them: they give first, no bracket, nothing is short");
});

test("who gives first: an offer's proposer view and a trade's own view map to the reader or the speaker", () => {
  assert.equal(offerGiver({ ...offerFromBruno, first: "them" }), "you", "the proposer's 'them' is the reader");
  assert.equal(offerGiver({ ...offerFromBruno, first: "me" }), "they", "the proposer's 'me' is the speaker");
  assert.equal(tradeGiver("me"), "you", "a trade's 'me' is me, the reader");
  assert.equal(tradeGiver("them"), "they", "a trade's 'them' is the partner");
});

test("a bad swap's note quotes both amounts, its own quotes escaped", () => {
  const judged: SwapJudgement = { handOver: '3 "oak" logs', receive: "1 emerald", verdict: "bad" };
  const note = badSwapNote({ give: [{ item: "bread", count: 2 }], get: [{ item: "emerald", count: 1 }] }, judged);
  assert.ok(note.includes(`(${JSON.stringify('3 "oak" logs')})`), note);
  assert.ok(note.includes(`(${JSON.stringify("1 emerald")})`), note);
});
