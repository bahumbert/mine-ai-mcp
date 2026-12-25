// The health line a shelter result ends with: did the stay heal her, and what food she needs for it (spec D3).
import { REGENERATION_HUNGER } from "../../../src/world/food.ts";
import { decimal } from "../condition.ts";

/** A health number read to one decimal, the way the line shows it: the comparison uses the same rounding. */
const tenths = (value: number): number => Number(value.toFixed(1));

/**
 * What the health did over the shelter: `before` and `after` are her health, `food` her hunger, `carriedFoodPoints` the food she carries.
 * `outside` is the night and hostile words of `dig-in.ts` ("" for none): said only after the "get_items food" clause, so a bot that can eat is not told more.
 */
export function shelterHealthWords(before: number, after: number, food: number, carriedFoodPoints: number, outside: string): string {
  const [from, to] = [tenths(before), tenths(after)];
  const line = to === 20 ? `health ${decimal(to)} of 20`
    : from === to ? `health ${decimal(to)} of 20 before and after: nothing healed`
      : to > from ? `health ${decimal(from)} -> ${decimal(to)} of 20`
        : `health ${decimal(from)} -> ${decimal(to)} of 20: you lost health${food === 0 ? " (food is 0: you are starving)" : ""}`;
  if (to === 20 || food >= REGENERATION_HUNGER) return line;
  if (carriedFoodPoints > 0) return `${line}; food is ${decimal(food)}/20 and health comes back only at ${REGENERATION_HUNGER} or more; you carry food: eat`;
  const rest = outside === "" ? "" : `; ${outside}`;
  return `${line}; food is ${decimal(food)}/20 and health comes back only at ${REGENERATION_HUNGER} or more; you carry no food: get_items food${rest}`;
}
