/**
 * The numbers `lead_animals` walks by. The four first ones are the facts row "Constants for the planned lead-animals constants module" of `animal-farm.md`
 * ("Tempt and follow", plan 2026-12-14-animal-farm-capture task b1d): each is derived from rows measured on the real 1.21.4 server at 20 and 10 tps, and a
 * value changed here asks for a new measurement (a test pins them). Two more are this module's own conventions, marked so.
 */

/** Blocks from the bot a follower is counted near at: the stand-off of a follower of a bot standing with the food, 2.11 (60 of 60 readings), plus 1. */
export const FOLLOW_NEAR = 3.11;

/** World ticks a leg's wait for the followers lasts: the worst rate's catch-up after an 8-block walk is 38 to 41 ticks at 10 tps, rounded up to 20. */
export const FOLLOW_WAIT = 60;

/** Blocks of a leg: what a follower walks in `FOLLOW_WAIT` ticks at the slowest measured pace, 0.087 x 60 = 5.2, rounded down. After a leg of this length at 10 tps a follower is about 5 behind, half the 10-block edge that lost cows (facts "Tempt and follow"). */
export const LEAD_LEG = 5;

/**
 * The largest inside, in blocks a side, a bring into a pen is admitted for: the largest the pen exit check kept at both rates (facts `animal-pen-exit.md` "For
 * `lead-pen.ts`", master's reading 2026-12-19 of plan 2026-12-14-animal-farm-capture-a4 outcome 1: arm N9, a 9 by 9 pen, 0 cows lost of 54 two-cow trials at 20 tps and 0 of 24 at
 * 10 tps, against 1 of 36 for exit A). Sizes 6 to 8 were not measured and are admitted with it **(unverified)**; a larger pen is refused with the number in the text, never chosen in code.
 */
export const LEAD_PEN_MAX_INSIDE = 9;

/** Blocks from the bot a grown animal still comes for the food from: 10 came in every trial at both rates, 11 and 12 in some only; plus 0.05, the fake's bound. */
export const TEMPT_RANGE = 10.05;

/**
 * Blocks a follower must have come nearer over a wait to count as following when it is not near yet. **A convention, not a measured value:** the slowest measured pace is
 * 0.087 blocks a server tick, so a follower that walks at all closes 1 block in about 12 ticks of a 60-tick wait; a stopped one (`stop dirt`, a wall) closes none.
 */
export const FOLLOW_PROGRESS = 1;

/** Waits in a row a follower may close less than `FOLLOW_PROGRESS` in before it is dropped as no longer following (parent plan, review 2026-12-14: two). */
export const FOLLOW_STALLS = 2;

/** The whole route to the point may be this many times its straight way (parent plan, review 2026-12-14: twice; measured once on the route read before the first leg, plan 2026-12-20-ranching-r1-fixes-a2 task B1); a longer one is refused, the animals cannot follow so far. */
export const LEAD_DETOUR_FACTOR = 2;

/** Blocks from a leg's point the walk may end within (a near goal, as the plan says: 1). */
export const LEAD_GOAL_RANGE = 1;
