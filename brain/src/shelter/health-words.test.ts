import assert from "node:assert/strict";
import test from "node:test";
import { shelterHealthWords } from "./health-words.ts";

// `shelterHealthWords(before, after, food, carried, outside)`: the health line a shelter result ends with (spec D3).
// `carried` is the name of the food she eats now, null for none. One row per case: the inputs and the exact line each gives.
// `outside` is the night and hostile words of `dig-in.ts`, "" for none.
const rows: readonly { readonly name: string; readonly args: readonly [number, number, number, string | null, string]; readonly line: string }[] = [
  { name: "full health says so and needs no food clause", args: [15, 20, 10, null, ""], line: "health 20 of 20" },
  { name: "health that rose says so, from and to, at food 18 with no clause", args: [12, 14, 18, null, ""], line: "health 12 -> 14 of 20" },
  { name: "health lost with food left says so, and the food clause names the carried food as the eat step", args: [14, 12, 10, "mutton", ""], line: "health 14 -> 12 of 20: you lost health; food is 10/20 and health comes back only at 18 or more; you carry mutton: {\"skill\":\"eat\",\"food\":\"mutton\"}" },
  { name: "health lost at food 0 says the bot is starving, and the clause names the missing food", args: [14, 12, 0, null, ""], line: "health 14 -> 12 of 20: you lost health (food is 0: you are starving); food is 0/20 and health comes back only at 18 or more; you carry no food: get_items food" },
  { name: "equal health says nothing healed, with the clause at food 17 and the carried chicken named", args: [13, 13, 17, "chicken", ""], line: "health 13 of 20 before and after: nothing healed; food is 17/20 and health comes back only at 18 or more; you carry chicken: {\"skill\":\"eat\",\"food\":\"chicken\"}" },
  { name: "equal health at food 18 has no food clause", args: [15, 15, 18, "chicken", ""], line: "health 15 of 20 before and after: nothing healed" },
  { name: "a 0.24 health against 0.21 is equal after rounding to one decimal", args: [0.21, 0.24, 18, null, ""], line: "health 0.2 of 20 before and after: nothing healed" },
  { name: "a health of 19.96 rounds to 20 and reads as full", args: [15, 19.96, 18, null, ""], line: "health 20 of 20" },
  { name: "no food carried at night with a hostile near: the outside words follow the get_items food step", args: [8, 8, 12, null, "it is still night outside; hostile mobs near: zombie 6 blocks"], line: "health 8 of 20 before and after: nothing healed; food is 12/20 and health comes back only at 18 or more; you carry no food: get_items food; it is still night outside; hostile mobs near: zombie 6 blocks" },
  { name: "food carried at night: the outside words are not said", args: [12, 12, 6, "mutton", "it is still night outside; hostile mobs near: zombie 6 blocks"], line: "health 12 of 20 before and after: nothing healed; food is 6/20 and health comes back only at 18 or more; you carry mutton: {\"skill\":\"eat\",\"food\":\"mutton\"}" },
];

for (const row of rows) {
  test(row.name, () => {
    assert.equal(shelterHealthWords(...row.args), row.line);
  });
}
