import assert from "node:assert/strict";
import test from "node:test";
import { homeHereIn, setDownWords } from "./set-down-words.ts";
import { vanillaItemFamilies } from "./testing.ts";

const stack = (name: string) => ({ name, families: vanillaItemFamilies(name) });

test("homeHereIn: only a home in this dimension is a home here", () => {
  assert.equal(homeHereIn(null, "overworld"), false);
  assert.equal(homeHereIn({ dimension: "the_nether" }, "overworld"), false);
  assert.equal(homeHereIn({ dimension: "overworld" }, "overworld"), true);
});

const BED_WORDS = "store_items stands your bed in your home";
const CHEST_WORDS = "store_items puts your chest down at your home when you store something and no chest there has room";
const FURNACE_WORDS = "no step sets a furnace down: get_items of a cooked or smelted item places it and uses it";
const TABLE_WORDS = "no step sets it down: crafting places it when it needs one";
const DOOR_WORDS = "no step sets it down: build at your house's door puts its door and sign in place";

test("setDownWords: a bed with a home in this dimension says store_items stands it in the home", () => {
  assert.equal(setDownWords(stack("white_bed"), true), BED_WORDS);
});

test("setDownWords: a bed with no home says nothing", () => {
  assert.equal(setDownWords(stack("white_bed"), false), null);
});

test("setDownWords: a chest with a home says store_items puts it down at the home", () => {
  assert.equal(setDownWords(stack("chest"), true), CHEST_WORDS);
});

test("setDownWords: a chest with no home says nothing", () => {
  assert.equal(setDownWords(stack("chest"), false), null);
});

test("setDownWords: with a warehouse the bot may use, a bed's and a chest's words name the home, where the step alone may go to the warehouse", () => {
  assert.equal(setDownWords(stack("white_bed"), true, true), 'store_items with "to":"home" stands your bed in your home');
  assert.equal(setDownWords(stack("chest"), true, true), 'store_items with "to":"home" puts your chest down at your home when you store something and no chest there has room');
  assert.equal(setDownWords(stack("white_bed"), false, true), null);
});

test("setDownWords: a furnace says no step sets it down, and names the step that places it", () => {
  assert.equal(setDownWords(stack("furnace"), true), FURNACE_WORDS);
  assert.equal(setDownWords(stack("furnace"), false), FURNACE_WORDS);
});

test("setDownWords: a crafting table says crafting places it when it needs one", () => {
  assert.equal(setDownWords(stack("crafting_table"), true), TABLE_WORDS);
});

test("setDownWords: a sign or a wooden door says build at the house's door puts them in place", () => {
  assert.equal(setDownWords(stack("oak_sign"), true), DOOR_WORDS);
  assert.equal(setDownWords(stack("oak_door"), true), DOOR_WORDS);
});

test("setDownWords: an item of no such kind says nothing", () => {
  assert.equal(setDownWords(stack("cobblestone"), true), null);
  assert.equal(setDownWords(stack("cobblestone"), false), null);
});
