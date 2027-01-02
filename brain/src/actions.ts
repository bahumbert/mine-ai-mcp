import { z } from "zod";
import { BUILD_ROLES, describeMaterials, FACINGS, turnFacing } from "./building/blueprint.ts";
import { PEN_SIZES, planPen } from "./building/pen.ts";
import { wallLine } from "./building/plan.ts";
import { starterUsage } from "./building/small-home.ts";
import { STRUCTURE_IDS, STRUCTURE_NOUNS } from "./building/structures.ts";
import { BUILD_AS, CLASSIC_SIZES, familiesOf, housesOf, TEMPLATES, type BuildAs, type Template } from "./building/templates.ts";
import { FARM_SIZES } from "./farming/plot.ts";
import { CHEST_FETCH_RANGE, FAR_TRIES, FETCH_RANGE } from "./gathering/limits.ts";
import { PLOT_SIDES, type PlotSide } from "./land/plots.ts";
import type { Position } from "./runtime-client.ts";
import { ASK_FACTS, ASK_HOW, PUT_FACTS } from "./relations/chest-lines.ts";
import { BUILT_IN_STANCES, type CombatStance } from "./combat-stances.ts";
import { CHEST_REACH, HOME_STORE, INVENTORY_SLOTS, STORE_HEAD } from "./inventory-room.ts";
import { LEVEL_LIMITS } from "./building/terrain.ts";
import { claimUsage } from "./village/offer.ts";
import { WALL_FIRST_CLAUSE } from "./work-rules.ts";
import { cutText, saidName, saidText } from "./said-text.ts";

const playerName = z.string().regex(/^[A-Za-z0-9_]{1,16}$/u, "a Minecraft username");
const minecraftId = z.string().regex(/^[a-z0-9_]+$/u, "a Minecraft id such as oak_log");
const coordinate = z.number().int().min(-30_000_000).max(30_000_000);
/**
 * The model's override of the keep-off of others' sign claims (spec 2026-11-25-sign-claims D6): absent, they are passed
 * over. Offered only by the refusals that name it, never by a usage line (plan 2026-11-25-sign-claims-a2).
 */
const ignoreClaims = z.boolean().optional();

const MAX_WANTED_BACK = 80;
/** What a `give_item` step wants from the player for the items; undefined when nothing, the word its usage line gives: a gift. */
const wantedBack = z.string().nullish().transform((text) => {
  const wanted = (text ?? "").trim().slice(0, MAX_WANTED_BACK);
  return wanted === "" || wanted.toLowerCase() === "nothing" ? undefined : wanted;
}).optional();

/** The runtime's `collect_block` limit (src/actions/collect-block/contract.ts `MAX_COLLECT_BLOCKS`). */
const MAX_COLLECT = 32;
/** Kinds of items one `get_items` step fetches: a house needs six. */
const MAX_GET_ITEMS = 8;
/** Kinds of items one `drop_item` step drops (src/actions/drop-item/contract.ts). */
const MAX_DROP_ITEMS = 12;
/** The kinds a `drop_item` or `store_items` step moves: no `count` means all of that item. */
const movedItems = z.array(z.strictObject({ item: minecraftId, count: z.number().int().min(1).max(2304).optional() })).min(1).max(MAX_DROP_ITEMS);
/** Farming this close to the middle of a farm she knows tends that farm instead of starting a new one. */
export const FARM_RANGE = 8;
/** `set_home` makes the nearest own house within this many blocks the home when none holds the bot (skills/set-home.ts). */
export const SET_HOME_RANGE = 16;
/** A follow_player on her own goal lasts this many minutes unless the step says otherwise (skills/follow.ts). */
export const FOLLOW_OWN_MINUTES = 5;
/** A place a farm or a pen names by its plot ("home", "pen 1", the room line's "south-east of your farm 64", and, for a pen only, the bot's own area: "#1 small rustic house (x y z to x y z)", a box or a point, read by plot-said.ts): the model's own words, 1 to 96 characters. */
const placeName = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}]*$/u, "a place name has no control characters");
/** `"none"` in a farm's or a pen's `beside` or `side`, or in an explore's or a wait's `for`, reads as not given (plan 2026-12-22-one-farm-per-order Task 1 step 1; plan 2026-12-26-l7-find-words Task 2); any other word is parsed as before. */
const noneIsNotGiven = (value: unknown): unknown => (value === "none" ? undefined : value);
const besideField = z.preprocess(noneIsNotGiven, placeName.optional()).optional();
const sideField = z.preprocess(noneIsNotGiven, z.enum(PLOT_SIDES).optional()).optional();
/** The `wall` step's take-down form, in its usage line and in the refusal of `"stretch":"take_down"`. */
const TAKE_DOWN_FORM = '{"skill":"wall","stretch":"<old id>","take_down":true}';
/** What the work prompt's wall line adds while an old stretch is due. */
export const WALL_TAKE_DOWN_USAGE = `${TAKE_DOWN_FORM} takes an old stretch down.`;
/** A `build`'s `beside`: a partner's plot with its owner ("Ayla_the_builder's farm 2", `village/partner-land.ts`): 1 to 40 characters (a farm's or a pen's place name takes up to 96). */
const partnerPlotField = z.preprocess(noneIsNotGiven, z.string().trim().min(1).max(40).regex(/^[^\p{Cc}]*$/u, "a place name has no control characters").optional()).optional();

/**
 * The runtime's `fight_player` `stop_when` ranges (src/actions/fight-player/contract.ts): `target_farther_than` starts
 * above one hit's knockback (a stone-sword hit pushed a player 1.99 blocks, `facts/survival-pvp.md`); health is 0-20 points.
 */
const FIGHT_FARTHER_MIN = 3;
export const FIGHT_FARTHER_MAX = 64;
const FIGHT_SECONDS_MAX = 600;
const stopWhen = z.strictObject({
  target_farther_than: z.number().min(FIGHT_FARTHER_MIN).max(FIGHT_FARTHER_MAX).optional(),
  my_health_at_most: z.number().min(0).max(20).optional(),
  target_health_at_most: z.number().min(0).max(20).optional(),
  hits_landed: z.number().int().min(1).optional(),
  game_seconds: z.number().min(1).max(FIGHT_SECONDS_MAX).optional(),
});

/** The ids of the house templates the brain knows, read from the template files at load: a `build` step may name any of them. */
const TEMPLATE_IDS = [...TEMPLATES.keys()] as [string, ...string[]];

/** The eight compass words the models use (and results say), as headings in degrees clockwise from north. */
export const COMPASS_HEADINGS = {
  north: 0, "north-east": 45, east: 90, "south-east": 135, south: 180, "south-west": 225, west: 270, "north-west": 315,
} as const;
const COMPASS_WORDS = Object.keys(COMPASS_HEADINGS) as [keyof typeof COMPASS_HEADINGS, ...(keyof typeof COMPASS_HEADINGS)[]];
/** The runtime's `explore_frontier` limit (src/actions/explore-frontier/contract.ts `MAX_EXPLORE_CHUNKS`). */
const MAX_EXPLORE_CHUNKS = 8;

/** The fields of a `pen` step, the ones each form takes or refuses (`PEN_FORMS`). */
type PenField = "size" | "animal" | "keep" | "beside" | "side" | "ignore_claims";

/**
 * What each `pen` form takes and needs (plan 2026-12-14-animal-farm-pen a6, herd e5, capture b6). One map: the schema's
 * refine accepts or refuses a step by it, and the refusal names the fields to remove or the field to add from it.
 */
const PEN_FORMS: Record<"build" | "bring" | "cull" | "release", { required: readonly PenField[]; allowed: readonly PenField[]; takes: string; needs: string }> = {
  build: { required: ["size"], allowed: ["size", "beside", "side", "animal", "ignore_claims"], takes: `size (${PEN_SIZES.min}-${PEN_SIZES.max}), beside, side, animal`, needs: `size (${PEN_SIZES.min}-${PEN_SIZES.max})` },
  bring: { required: ["animal"], allowed: ["animal"], takes: "animal", needs: "animal" },
  cull: { required: ["animal"], allowed: ["animal", "keep"], takes: "animal, keep", needs: "animal" },
  release: { required: [], allowed: ["animal"], takes: "animal", needs: "" },
};

/** The build step's refusal when it gives both `own` and `for`: which half fits which order (live stage 1d: both retries kept the wrong one). */
export const OWN_FOR_REFUSAL = `give "own":true when the house is yours (you were asked to build yourself one, or it is for your own goal), or "for":"<player>" when it is for a player who is not the one asking; never both`;
/** The build step's refusals of a step with `as` that also names an owner, or a structure other than a house. */
const AS_OWNER_REFUSAL = `with "as" you are its builder: leave "own" and "for" out`;
const AS_HOUSE_REFUSAL = `with "as" the structure is a house: leave "structure" out`;

/** Why a build step may not name `template` as it does; null when it may. A warehouse design is no home, free house or ordered house. */
export function warehouseStepIssue(template: Template, as: BuildAs | undefined): string | null {
  if (template.warehouse !== true || as === "warehouse") return null;
  // A non-member is refused `as`, so both ways out are named.
  return `the template ${template.id} is a village warehouse: a village member builds it with "as":"warehouse"; for a house of your own name another "template"`;
}

/** The items a step asks another bot for: one or two kinds, each 1 to 64. */
const askedItems = z.array(z.strictObject({ item: minecraftId, count: z.number().int().min(1).max(64) })).min(1).max(2);
/** The whisper that asks for them: the model's own words, no longer than {@link ASKING_WORDS_MAX}. */
const ASKING_WORDS_MAX = 100;
const askingWords = z.string().min(1).max(ASKING_WORDS_MAX);

/**
 * The basic functions the models compose (ADR-008, ADR-011): one is chosen at a time, validated here and run in code
 * by `skills.ts`, so whatever anyone writes, the worst outcome is a sequence of these.
 */
export const stepSchema = z.discriminatedUnion("skill", [
  z.strictObject({ skill: z.literal("follow_player"), player: playerName, distance: z.number().int().min(1).max(8).default(3), minutes: z.number().int().min(1).max(15).optional() }),
  z.strictObject({ skill: z.literal("go_to_player"), player: playerName }),
  z.strictObject({ skill: z.literal("go_to"), x: coordinate, y: z.number().int().min(-64).max(320).optional(), z: coordinate }),
  z.strictObject({ skill: z.literal("recover_items"), x: coordinate.optional(), z: coordinate.optional() })
    .refine((step) => (step.x === undefined) === (step.z === undefined), { message: "recover_items takes x and z together, or neither" }),
  z.strictObject({
    skill: z.literal("explore"),
    toward: z.enum(COMPASS_WORDS),
    chunks: z.number().int().min(1).max(MAX_EXPLORE_CHUNKS).default(4),
    for: z.preprocess(noneIsNotGiven, minecraftId.optional()).optional(),
  }),
  z.strictObject({ skill: z.literal("collect_block"), block: minecraftId, count: z.number().int().min(1).max(MAX_COLLECT).default(1), caves: z.enum(["avoid", "accept"]).optional(), ignore_claims: ignoreClaims }),
  z.strictObject({ skill: z.literal("give_item"), player: playerName, item: minecraftId, count: z.number().int().min(1).max(64).default(1), in_return: wantedBack }),
  // Asks a bot of this brain for items out of its chest, or ("put") to keep items in it (spec 2026-12-23-collab-s2a-chests D3, D11): the whisper `say` asks, the answer comes later.
  z.strictObject({
    skill: z.literal("ask_chest"),
    owner: playerName,
    op: z.enum(["take", "put"]),
    items: askedItems,
    say: askingWords,
  }),
  // Asks the village members that like a work to fetch items of it, or stops asking (spec 2026-12-23-collab-s2b-needs D4): no usage line offers it.
  z.strictObject({ skill: z.literal("ask_help"), items: askedItems.optional(), say: askingWords.optional(), cancel: z.literal(true).optional() })
    .refine((step) => (step.cancel === undefined ? step.items !== undefined && step.say !== undefined : step.items === undefined && step.say === undefined), { message: `ask_help takes "items" and "say", or "cancel": true alone` }),
  // One trip from the old house's chests to the new home after a move (spec 2026-12-23-collab-s2b-needs D8).
  z.strictObject({ skill: z.literal("move_things") }),
  // Several at once (live 2026-10-04: a full inventory took 20 steps of dropping one item each); one item still reads.
  z.strictObject({
    skill: z.literal("drop_item"),
    items: movedItems.optional(),
    item: minecraftId.optional(),
    count: z.number().int().min(1).max(2304).optional(),
  }).refine((step) => (step.items === undefined) !== (step.item === undefined), { message: "drop_item takes items: [{item, count}, ...]" }),
  z.strictObject({ skill: z.literal("store_items"), items: movedItems, to: z.enum(["home", "warehouse"]).optional() }),
  z.strictObject({ skill: z.literal("craft_item"), item: minecraftId, count: z.number().int().min(1).max(64).default(1) }),
  z.strictObject({
    skill: z.literal("get_items"),
    items: z.array(z.strictObject({ item: minecraftId, count: z.number().int().min(1).max(256) })).min(1).max(MAX_GET_ITEMS),
    caves: z.enum(["avoid", "accept"]).optional(),
    ignore_claims: ignoreClaims,
  }),
  z.strictObject({ skill: z.literal("eat"), food: minecraftId }),
  z.strictObject({ skill: z.literal("equip"), item: minecraftId.optional(), best: z.literal(true).optional() })
    .refine((step) => (step.item === undefined) !== (step.best === undefined), { message: "equip takes item or best: true" }),
  z.strictObject({ skill: z.literal("sleep"), home: z.literal(true).optional() }),
  z.strictObject({ skill: z.literal("dig_shelter"), minutes: z.number().int().min(1).max(15).optional(), home: z.literal(true).optional() }),
  z.strictObject({ skill: z.literal("combat_stance"), stance: z.string().trim().min(1).max(40) }),
  z.strictObject({ skill: z.literal("hunt"), mob: minecraftId, drop: minecraftId, count: z.number().int().min(1).max(16).default(1) }),
  z.strictObject({
    skill: z.literal("protect_area"),
    // A 21 x 21 plot around the player (skills/protect-area.ts); no coordinates, no radius (plan 2026-12-21-land-plots-w2 Task 7).
    player: playerName,
    label: z.string().trim().min(1).max(80),
  }),
  z.strictObject({ skill: z.literal("release_area"), area: z.number().int().positive() }),
  z.strictObject({
    skill: z.literal("level_area"),
    x1: coordinate.optional(),
    z1: coordinate.optional(),
    x2: coordinate.optional(),
    z2: coordinate.optional(),
    around: playerName.optional(),
    radius: z.number().int().min(2).max(16).default(5),
    markers: minecraftId.optional(),
    y: z.number().int().min(-64).max(320).optional(),
    fill: minecraftId.optional(),
    ignore_claims: ignoreClaims,
  }),
  z.strictObject({
    skill: z.literal("farm"),
    crop: minecraftId.optional(),
    size: z.literal(FARM_SIZES).optional(),
    grow: z.literal(false).optional(),
    beside: besideField,
    side: sideField,
    ignore_claims: ignoreClaims,
  }),
  z.strictObject({
    skill: z.literal("build"),
    structure: z.enum(STRUCTURE_IDS).default("house"),
    /** The house to build, any template of any family. */
    template: z.enum(TEMPLATE_IDS).optional(),
    /** Short for the persona's own classic house of that size; with no template and no size it is the small one (`build` applies it, so a template and a size can be told apart). */
    size: z.enum(CLASSIC_SIZES).optional(),
    x: coordinate.optional(),
    y: z.number().int().min(-64).max(320).optional(),
    z: coordinate.optional(),
    /** The side the structure faces (a house's door looks out of it, a wall's start side), whatever side the player is on; a repeat step carries it. */
    facing: z.enum(FACINGS).optional(),
    /** Other blocks than the template's for some roles (a full block for each but window, door, accent and railing; a door block for the door; window, accent and railing may be "air"): the house is temporary. */
    materials: z.partialRecord(z.enum(BUILD_ROLES), z.string().min(1), { error: (issue) => (Array.isArray(issue.input) ? `materials is a map from a role to a block id, {"<role>":"<block id>"}, not a list` : undefined) }).optional(),
    /** The house is the bot's own (it was asked to build itself one, or it is for its own goal), not the asker's. */
    own: z.boolean().optional(),
    /** The player the house is for when it is not the one asking (a step a result gives keeps it). */
    for: playerName.optional(),
    /** While moving beside a village partner (spec D6), or with `as`: a plot and its side, from the room line. */
    beside: partnerPlotField,
    side: sideField,
    /** A house for the village, not a home: the shared warehouse or a free house (plan 2026-12-23-collab-s3-warehouse). */
    as: z.enum(BUILD_AS).optional(),
    ignore_claims: ignoreClaims,
  }).refine((step) => step.template === undefined || step.size === undefined, "give template or size, not both")
    .refine((step) => step.as !== undefined || !(step.own === true && step.for !== undefined), OWN_FOR_REFUSAL)
    .refine((step) => step.as === undefined || (step.own === undefined && step.for === undefined), AS_OWNER_REFUSAL)
    .superRefine((step, context) => {
      const template = step.template === undefined ? undefined : TEMPLATES.get(step.template);
      if (template !== undefined && template.structure !== step.structure) context.addIssue({ code: "custom", message: `the template ${template.id} is a ${template.structure}: give "structure":"${template.structure}"` });
      if (step.structure !== "house" && step.template === undefined) context.addIssue({ code: "custom", message: `a ${step.structure} names its template: "template":"<id>"` });
      if (step.structure !== "house" && step.size !== undefined) context.addIssue({ code: "custom", message: `"size" is for a house: give "template"` });
      if (step.structure !== "house" && step.as !== undefined) context.addIssue({ code: "custom", message: AS_HOUSE_REFUSAL });
      const designIssue = template === undefined ? null : warehouseStepIssue(template, step.as);
      if (designIssue !== null) context.addIssue({ code: "custom", message: designIssue });
    }),
  z.strictObject({ skill: z.literal("improve_house"), roles: z.array(z.enum(BUILD_ROLES)).min(1).optional() }),
  z.strictObject({ skill: z.literal("abandon_house") }),
  z.strictObject({ skill: z.literal("list_houses"), family: z.string().trim().min(1).max(40) }),
  z.strictObject({ skill: z.literal("wait"), seconds: z.number().int().min(5).max(60), for: z.preprocess(noneIsNotGiven, playerName.optional()).optional() }),
  z.strictObject({ skill: z.literal("set_home") }),
  // The door of a free house to make this bot's home (spec 2026-12-23-collab-s3-warehouse D6): offered only with a claim to make (`village/offer.ts`).
  // `say`: the words to the members, when its village votes on the claim (S4 D5).
  z.strictObject({ skill: z.literal("claim_house"), x: coordinate, y: z.number().int().min(-64).max(320), z: coordinate, say: z.string().trim().min(1).max(100).optional() }),
  // No spacing key: the grid's spacing is code, from the light of the block placed (owner 2026-12-11, spec 2026-12-11-l6-light-at-home O2).
  z.strictObject({ skill: z.literal("light_zone"), zone: z.enum(["interior", "area"]), block: minecraftId.optional() }),
  // No count, no box: the runtime's own limits (4 animals, 16 blocks) apply; a pen's box joins with the pen (plan 2026-12-14-animal-farm-shearing f4 review).
  z.strictObject({ skill: z.literal("use_on"), animal: minecraftId, item: minecraftId }),
  // No count, no box, no pen: the runtime picks the pair and the food from the game's tags; `food` names one for a kind with no tag (plan 2026-12-14-animal-breeding Task 10).
  z.strictObject({ skill: z.literal("breed"), animal: minecraftId, food: minecraftId.optional(), in: z.literal("pen").optional() }),
  // `build` asks a size (the fences it takes) and takes an `animal` (its kind's pen, plan 2026-12-21-several-pens Task 4a); `release` frees the pen of that kind, or the one for any kind with none named (plan 2026-12-14-animal-farm-pen a6).
  // `cull` kills the grown animals of one kind beyond `keep`, the model's own number (no default, plan 2026-12-14-animal-farm-herd e5); a cull sent with no `keep` parses and the skill answers what it needs.
  // `bring` leads animals of one kind near the bot into the pen (plan 2026-12-14-animal-farm-capture b6): the kind only, the pen and the food are the bot's own.
  z.strictObject({ skill: z.literal("pen"), do: z.enum(["build", "release", "cull", "bring"]), size: z.number().int().min(PEN_SIZES.min).max(PEN_SIZES.max).optional(), animal: minecraftId.optional(), keep: z.number().int().min(0).max(64).optional(), beside: besideField, side: sideField, ignore_claims: ignoreClaims })
    .superRefine((step, ctx) => {
      const form = PEN_FORMS[step.do];
      const extra = (["size", "animal", "keep", "beside", "side", "ignore_claims"] as const).filter((field) => step[field] !== undefined && !form.allowed.includes(field));
      const missing = form.required.filter((field) => step[field] === undefined);
      if (extra.length > 0) ctx.addIssue({ code: "custom", message: `pen ${step.do} takes ${form.takes}${form.allowed.length > 0 ? " only" : ""}: remove ${extra.join(", ")}`, input: step });
      else if (missing.length > 0) ctx.addIssue({ code: "custom", message: `pen ${step.do} needs ${form.needs}`, input: step });
    }),
  z.strictObject({ skill: z.literal("fight_player"), player: playerName, stop_when: stopWhen.optional() }),
  z.strictObject({ skill: z.literal("call_off_fight"), player: playerName }),
  // One stretch or gate of the village wall, or an old stretch taken down (spec 2026-12-23-collab-s5-walls D6, D9).
  z.strictObject({ skill: z.literal("wall"), stretch: z.string().trim().min(1).max(40).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u, "a wall id has no control characters"), block: minecraftId.optional(), gate: minecraftId.optional(), take_down: z.literal(true).optional() })
    .superRefine((step, ctx) => {
      // The field's name sent as the id (first bench, 2026-12-25: 20 of 40 take-down answers): one advice, the right form.
      if (step.stretch === "take_down") {
        ctx.addIssue({ code: "custom", path: ["stretch"], message: `"take_down" is no wall id: "stretch" names one from your wall list; an old stretch is taken down with ${TAKE_DOWN_FORM}` });
      } else if (step.take_down === true ? step.block !== undefined || step.gate !== undefined : (step.block === undefined) === (step.gate === undefined)) {
        ctx.addIssue({ code: "custom", message: `wall takes "stretch" with "block" (a stretch) or "gate" (a gate), or with "take_down": true alone` });
      }
    }),
]);

export type Step = z.infer<typeof stepSchema>;

/** The skill names of the step schema: a refused field whose value is one of them names that skill. */
const STEP_SKILL_NAMES = new Set<string>(stepSchema.options.map((candidate) => candidate.shape.skill.value));

/** The skill names the refused fields of a raw step hold (`structure: "pen"`), each once, in the order the issues come. */
function skillNamesInRefusedFields(raw: unknown, error: z.ZodError): string[] {
  const names = new Set<string>();
  for (const issue of error.issues) {
    if (issue.path.length === 0) continue;
    let value: unknown = raw;
    for (const key of issue.path) value = typeof value === "object" && value !== null ? (value as Record<PropertyKey, unknown>)[key] : undefined;
    if (typeof value === "string" && STEP_SKILL_NAMES.has(value)) names.add(value);
  }
  return [...names];
}

const nestedText = { reason: z.string().optional(), summary: z.string().optional() };
/** An end written as the step's skill, its text also under the same end's own key or not; the other end's key refuses it. */
const nestedEnd = z.union([
  z.object({ skill: z.literal("done"), done: z.string().optional(), give_up: z.undefined().optional(), ...nestedText }),
  z.object({ skill: z.literal("give_up"), give_up: z.string().optional(), done: z.undefined().optional(), ...nestedText }),
]);
const keyedEnd = z.union([z.strictObject({ done: z.string() }), z.strictObject({ give_up: z.string() })]);

/**
 * A work reply that ends the objective, read from its "step": "give_up" or "done" written as a skill (live 2026-10-03,
 * twice in a row: the reason, "all nearby oak logs are in protected areas", was lost with the rejected reply), or as the
 * step's own key (live 2026-12-08 s1: 4 calls, 2 failed, all in a hit event's later decision). The text it carries is
 * kept, the thought when it carries none. Null for any other step.
 */
export function endOfWorkReply(step: unknown, thought: string): { kind: "done"; summary: string } | { kind: "give_up"; reason: string } | null {
  const nested = nestedEnd.safeParse(step);
  if (nested.success) {
    const text = nested.data.done ?? nested.data.give_up ?? nested.data.reason ?? nested.data.summary ?? thought;
    return nested.data.skill === "done" ? { kind: "done", summary: text } : { kind: "give_up", reason: text };
  }
  const keyed = keyedEnd.safeParse(step);
  if (!keyed.success) return null;
  return "done" in keyed.data ? { kind: "done", summary: keyed.data.done } : { kind: "give_up", reason: keyed.data.give_up };
}

/** The fields a step skill's schema takes besides `skill`, quoted for a refusal. */
function takenFields(shape: object): string {
  const fields = Object.keys(shape).filter((name) => name !== "skill").map((name) => `"${name}"`);
  return fields.length === 0 ? "no fields besides skill" : fields.join(", ");
}

/**
 * Why a step was refused, in words a model can act on: zod's text, plus, when the skill is known and the step carried
 * fields it does not have, the fields it does accept (read from its own schema, so every skill's list is current).
 * A refused field whose value is a skill name adds that skill's usage line when the work prompt offers it
 * (`offeredLines`: skill name to its line), else that the skill is not offered now (plan 2026-12-19-animal-farm-pen-a4 f3).
 */
export function describeStepError(raw: unknown, error: z.ZodError, offeredLines: ReadonlyMap<string, string> = new Map()): string {
  const text = z.prettifyError(error);
  const skill = typeof raw === "object" && raw !== null ? (raw as { skill?: unknown }).skill : undefined;
  const extra = error.issues.some((issue) => issue.code === "unrecognized_keys" && issue.path.length === 0);
  const option = extra ? stepSchema.options.find((candidate) => candidate.shape.skill.value === skill) : undefined;
  const errorText = option === undefined ? text : `${text}\n${String(skill)} takes only: ${takenFields(option.shape)}`;
  const named = skillNamesInRefusedFields(raw, error).map((name) => {
    const line = offeredLines.get(name);
    return line === undefined ? `\n${name} is a skill that is not offered now: pick one of the listed skills` : `\n${name} is a skill: ${line}`;
  });
  return `${errorText}${named.join("")}`;
}
export type SkillName = Step["skill"];

/** What a `drop_item` step drops, whichever form it was written in. */
export function dropEntries(step: Extract<Step, { skill: "drop_item" }>): readonly { readonly item: string; readonly count?: number | undefined }[] {
  return step.items ?? (step.item === undefined ? [] : [{ item: step.item, count: step.count }]);
}

export const SKILL_NAMES = [
  "follow_player", "go_to_player", "go_to", "recover_items", "explore", "collect_block", "give_item", "ask_chest", "ask_help", "move_things", "drop_item", "store_items", "craft_item", "get_items", "eat", "equip", "sleep", "dig_shelter", "combat_stance", "hunt", "protect_area", "release_area", "level_area", "build", "improve_house", "abandon_house", "list_houses", "set_home", "claim_house", "light_zone", "farm", "use_on", "pen", "breed", "wait", "fight_player", "call_off_fight", "wall",
] as const satisfies readonly SkillName[];

/** The two fight skills of the default menu, named apart for the pvp-choices bench's arms. */
export const FIGHT_SKILL_NAMES = ["fight_player", "call_off_fight"] as const satisfies readonly SkillName[];

/** The reason a situation stops a step with: a hand-off's drop goes on under it to its answer; every other reason cuts it. */
export const SITUATION_STOP = new DOMException("stopped for a situation", "AbortError");

/** A skill the chat and goal tiers name among what the bot can do. */
const NAMED = { offeredOnly: false } as const;
/** A skill only the work tier shows, in the states that call for it: the chat and goal tiers never name it. */
const OFFERED = { offeredOnly: true } as const;

/**
 * What each skill is: `offeredOnly` (required, so a new skill says it); how a situation's answer may treat a running step, spec
 * 2026-11-15-p4-18 D2; `endsForChoice`: a step another event's answer chose ends it (a7 Design C: a whole-night sleep).
 */
export const SKILL_TRAITS: Record<SkillName, { readonly offeredOnly: boolean; readonly finishesInPlace?: true; readonly answersNight?: true; readonly endsForChoice?: true }> = {
  follow_player: NAMED, go_to_player: NAMED, go_to: NAMED, recover_items: NAMED, explore: NAMED, collect_block: NAMED, give_item: NAMED,
  ask_chest: { ...OFFERED, finishesInPlace: true }, ask_help: { ...OFFERED, finishesInPlace: true }, move_things: OFFERED,
  drop_item: NAMED, store_items: NAMED, craft_item: NAMED, get_items: NAMED,
  eat: { ...NAMED, finishesInPlace: true }, equip: { ...NAMED, finishesInPlace: true }, sleep: { ...NAMED, finishesInPlace: true, endsForChoice: true }, dig_shelter: { ...NAMED, answersNight: true },
  combat_stance: { ...NAMED, finishesInPlace: true },
  hunt: NAMED, protect_area: NAMED, release_area: NAMED, level_area: NAMED, build: NAMED, improve_house: NAMED, abandon_house: NAMED, list_houses: NAMED, set_home: NAMED,
  claim_house: OFFERED, light_zone: NAMED, farm: NAMED, use_on: OFFERED, pen: OFFERED, breed: OFFERED, wait: NAMED,
  fight_player: NAMED, call_off_fight: NAMED, wall: OFFERED,
};

/** The gates a new pen takes: the plan's own count (plan 2026-12-19-l6-review-b-fixes Task 13), never typed here. */
const NEW_PEN_GATES = planPen({ x: 0, y: 0, z: 0 }, "north", PEN_SIZES.min).gates.length;
/** The wall clause of the build line, present only when the registry holds a wall (plan 2026-11-29-build-engine-stages-order-registry-a1 T10). */
function wallsUsage(templates: ReadonlyMap<string, Template>): string {
  const walls = [...templates.values()].filter((template) => template.structure === "wall");
  if (walls.length === 0) return "";
  const facings = FACINGS.map((facing) => `"${facing}" runs it ${turnFacing("east", facing)}`).join(", ");
  return `. Walls: {"skill":"build","structure":"wall","template":"<id>","x","y","z","facing":"<${FACINGS.join("|")}>"} builds a straight wall whose first block stands at x y z (walking level), its front toward facing: ${facings} from there${WALL_FIRST_CLAUSE}. Walls you know: ${walls.map(wallLine).join(", ")}`;
}

/**
 * The `build` line: the ids of the character's own family's houses, then the step that gives each one's details
 * (`list_houses`, which reads any family, the character's own included), then the other families and the step that
 * reads their houses. The details are not in this line: one line per house made the work tier over its budget.
 */
function buildUsage(family: string, templates: ReadonlyMap<string, Template>, asHouse: string): string {
  const own = housesOf(templates).filter((template) => template.family === family);
  const others = familiesOf(templates).filter((other) => other !== family);
  const lookup = (lead: string) => `${lead} house families you know: ${others.join(", ")}: {"skill":"list_houses","family":"<family>"} shows their houses.`;
  const details = `{"skill":"list_houses","family":"<family>"} gives each one's size, materials, what its first stage takes and description.`;
  const houses = own.length > 0
    ? `Your ${family} houses: ${own.map((template) => template.id).join(", ")}; ${details}${others.length > 0 ? ` ${lookup("Other")}` : ""}`
    : `You know no ${family} houses${others.length > 0 ? `; ${lookup("other")}` : "."}`;
  return `{"skill":"build","template":"<id>"}  build a house near you, door facing the player it is for (else north); add "x","y","z" (the door, at walking level) to build it there: it walks there itself; it levels the site first (trees, slopes, holes) and builds in stages (floor, walls, roof...). Send it first, before fetching anything: it starts once you carry the first stage's blocks, else its result names exactly what the next stage lacks (fetch exactly those items, and at least the blocks to stand on); it stops between stages the same way; the step its result gives goes on. ${houses}${asHouse} {"skill":"build","size":"<${CLASSIC_SIZES.join("|")}>"} is short for your own ${CLASSIC_SIZES.join(" or ")} house (give template or size, not both). Add "materials":{"<role>":"<block id>"} (roles: ${BUILD_ROLES.join(", ")}) to build parts with other blocks you carry (a full block for every role but a door, which must be a door block, and window, accent and railing, which may be "air"); the house is then temporary, its parts swappable later; add "own":true when the house is yours (asked to build yourself one, or for your own goal), not the asker's; "for":"<player>" when it is that player's and they are not the one asking`;
}

/**
 * The `move_things` line: what the step does by itself, so no walk is sent before it, and the old house's door when known
 * (spec 2026-12-23-collab-s2b-needs D8; measured 2026-12-25: without it every answer sent `go_to`).
 */
export function moveThingsUsage(oldDoor?: Position): string {
  const door = oldDoor === undefined ? "" : ` (door ${oldDoor.x} ${oldDoor.y} ${oldDoor.z})`;
  return `{"skill":"move_things"}  get your things from your old house${door}: no need to walk there first, it walks to your chests there by itself, takes a load, walks home and stores it; once they are empty, a trip gives the old land up`;
}

/** The `ask_chest` line for the ops its offers call for: "take" (goods), "put" (room in their chest), or both. */
export function askChestUsage(ops: readonly ("take" | "put")[] = ["take"]): string {
  const op = ops.map((entry) => `"${entry}"`).join("|");
  const does = ops.length > 1 ? `ask them for items from their chest ("take"), or to keep items of yours in it ("put"), ${ASK_HOW}; after their yes, get_items takes them from that chest and store_items puts them there`
    : ops[0] === "put" ? `ask them to keep items in their chest ${PUT_FACTS}` : `ask them for items from their chest ${ASK_FACTS}`;
  return `{"skill":"ask_chest","owner":"<username>","op":${op},"items":[{"item":"<item id>","count":<n>}],"say":"<your words, at most ${ASKING_WORDS_MAX} characters>"}  ${does}`;
}

/**
 * One line per skill for the prompts: exact JSON shape, then what it does. `family` is the character's own family of
 * houses: the `build` line lists the ids of its houses, and names the families of `templates` besides it. `noFarm`: the bot
 * keeps no farm and has no farm plot, so the farm line says only how to send a new one (`noFarmOffered`). `asHouse` is a
 * house step for a use besides a home (the village warehouse's): it ends the `build` line's house part.
 */
export function skillUsage(skill: SkillName, family: string, templates: ReadonlyMap<string, Template> = TEMPLATES, stances: readonly CombatStance[] = BUILT_IN_STANCES, noFarm = false, asHouse = ""): string {
  switch (skill) {
    case "follow_player": return `{"skill":"follow_player","player":"<username>","distance":3}  follow that player: asked by them, it lasts until they stop talking to you for 10 minutes (or say stop); on your own, add "minutes":<1-15> for how long (${FOLLOW_OWN_MINUTES} without it)`;
    case "go_to_player": return `{"skill":"go_to_player","player":"<username>"}  walk up to that player once`;
    case "go_to": return `{"skill":"go_to","x":0,"z":0}  walk to block x z, to the open floor there; add "y":<n> to go to a floor under the ground`;
    case "recover_items": return `{"skill":"recover_items"}  go to where you last died and pick up what you dropped there`;
    case "explore": return `{"skill":"explore","toward":"<${COMPASS_WORDS.join("|")}>","chunks":<1-${MAX_EXPLORE_CHUNKS}>,"for":"<id>"}  ("for", optional: the game id of a block, creature, creature drop or biome; leave it out to just explore) walk that way past the edge of the land you know (4 chunks of 16 blocks take about a minute), to find what you know of nowhere ("for": it stops once one is within reach and says where; get_items itself goes to a block you know of; sheep need only be in sight and get_items hunts their drops (zombie: a hunt step); for a biome such as plains, it stops once one is in reach); it stops at wide water unless you carry a boat (it then crosses by boat); you stay where it ends, so fetch or build there, or go back`;
    case "collect_block": return `{"skill":"collect_block","block":"<block id>","count":<1-${MAX_COLLECT}>}  find, walk to and mine the nearest such blocks within ${FETCH_RANGE} blocks by itself (no need to look for them first; farther, it says where you last saw some); name the block, not the drop (stone drops cobblestone; oak_log, dirt, coal_ore...; optional "caves" as for get_items)`;
    case "give_item": return `{"skill":"give_item","player":"<username>","item":"<item id>","count":<1-64>,"in_return":"<what you want for it, or nothing>"}  walk to the player and hand over items you carry`;
    case "ask_chest": return askChestUsage();
    // No usage line: no prompt offers ask_help; the result that offers it gives its form (spec 2026-12-23-collab-s2b-needs D3).
    case "ask_help": return "";
    // Shown only while a moved home leaves old land and no situation event decides (spec 2026-12-23-collab-s2b-needs D8).
    case "move_things": return moveThingsUsage();
    case "drop_item": return `{"skill":"drop_item","items":[{"item":"<item id>","count":<n>}, ...]}  get rid of items you carry: into your own chest within ${CHEST_REACH} blocks when one has room and does not hold a full stack of that item yet, else buried in a small hole beside you (lost, so you do not pick them up again), up to ${MAX_DROP_ITEMS} kinds in one step (no "count": all of that item), e.g. to make room: crafting and gathering stop when all ${INVENTORY_SLOTS} inventory slots are taken, and a slot is freed only when a whole stack goes, so drop all of everything you do not need at once`;
    case "store_items": return `${STORE_HEAD}}  ${HOME_STORE}`;
    case "craft_item": return `{"skill":"craft_item","item":"<item id>","count":<1-64>}  craft from your inventory: at a crafting table near you (it walks there), else one you carry, set down; with none it makes one first (it may chop wood for it); intermediate items (planks, sticks) are crafted automatically; it never gathers the item's other materials`;
    case "get_items": return `{"skill":"get_items","items":[{"item":"<item id>","count":<n>}]}  get <n> more of up to ${MAX_GET_ITEMS} item kinds: chop, dig (crafts a wooden pickaxe for stone), craft with a carried table or smelt (gathers input/fuel, crafts a furnace); keep carried items, then return here; it first takes what the chests you know of within ${CHEST_FETCH_RANGE} blocks hold; it fetches within ${FETCH_RANGE} blocks, else walks to the nearest places where you saw such blocks or animals (up to ${FAR_TRIES}); knowing none, it says so (explore for it); takes minutes; item "food" gets the nearest food there is; optional "caves":"avoid"|"accept" (omit for your own caution; accept enters caves)`;
    case "eat": return `{"skill":"eat","food":"<carried food id>"}  eat something you carry`;
    case "equip": return `{"skill":"equip","item":"<carried item id>"} or {"skill":"equip","best":true}  hold or wear a carried item; best: the best carried armour, shield and weapon, each in its slot`;
    case "sleep": return `{"skill":"sleep"}  sleep in a bed, which makes it your respawn point: a free bed nearby, else the one you carry, placed and left in a protected region; elsewhere at night it digs a shelter for it and leaves with it at dawn (sleeps at night or in thunder; by day sets respawn, but takes back a bed it put outside a region)`;
    case "dig_shelter": return `{"skill":"dig_shelter"}  dig a closed hole near you (about 20 s; not with a monster on you), roof it with a carried block and wait inside until day, then climb out of a dug hole; where you already stand in a closed cell you stay in it (inside, health comes back only while food is 18 or more); it needs "minutes":<1-15> unless night is under 0.4 min away or here; in your own small home add "home":true to shut yourself in there`;
    case "combat_stance": return `{"skill":"combat_stance","stance":"<name>"}  choose your fight reflex until changed (also after death), by your character and last fights: ${stances.map(stanceUsage).join("; ")}. Takes effect at once, even mid-fight.`;
    case "hunt": return `{"skill":"hunt","mob":"<entity id>","drop":"<item id>","count":<1-16>}  hunt nearby mobs for that many drops (hostile mobs need a carried shield; a mob that outmatches your weapon and armour is refused)`;
    case "level_area": return `{"skill":"level_area","markers":"<block id>"}  flatten (level, terraform) the zone between the nearest 2-4 blocks of that kind a player placed as markers: it finds the markers itself (do not look for them first) and keeps them, digs everything above their level and fills holes below, with the right tool for each block (it fetches the tools and fill it needs); add "y":<walking level> for another height. Or {"skill":"level_area","around":"<username>","radius":<2-16>} for a square around a player at their level (your own name for around yourself, never the speaker's name for "around you"), or "x1","z1","x2","z2" corners with "y" (they keep no block; when a player placed markers, use "markers" so they stay); at most ${LEVEL_LIMITS.side} by ${LEVEL_LIMITS.side}; holes, water and drops get a one-block floor of dirt (or spare stone), or of the block in "fill":"<block id>" when one is asked for; takes minutes`;
    case "protect_area": return `{"skill":"protect_area","player":"<username>","label":"<short name>"}  keep your own digging and placing out of another player's home: a 21 x 21 plot around where they stand; you can still walk there`;
    case "release_area": return `{"skill":"release_area","area":<area number>}  stop protecting another player's area, a box of yours that is no part of your land, or your home plot with no house, so you may dig and place blocks there again: what it protects can then be dug up; your other plots and boxes stay with their builds (a pen: pen do:"release"); another player's area is released only when they say so`;
    case "farm": return `{"skill":"farm","crop":"<item to plant>"}  make a crop farm like a player on a plot touching your land: leveled, water poured in its middle, tilled and planted with the crop item; needs a hoe, one or more of the crop item (a harvest is planted from its seed: no harvest needed) and a bucket (or a water bucket) carried; ${noFarm ? `send it alone: the step finds the place beside your land, walks there and levels it; a place of your own choice goes in "beside" (home) and "side" (a direction from it)` : `farming one of your farms again harvests what is ripe and replants it, then grows it with the crop item left, then, on an objective of your own, makes a new one close by (add "grow":false to only tend it): within ${FARM_RANGE} blocks of it send the crop alone, from farther also "beside":"farm" (or "farm 2"); a new plot takes "beside" and "side" of a place of the room line (a farm's name without "side", for its own crop, works on that farm)`}; what you reap on another member's farm is that member's`;
    case "build": return buildUsage(family, templates, asHouse) + wallsUsage(templates) + starterUsage(family, templates);
    case "improve_house": return `{"skill":"improve_house","roles":["<role>", ...]}  swap your home's swappable temporary parts (else your latest temporary house's) for the house's own blocks, in place: the roles listed, or all but a small home's door; carry every block first`;
    case "abandon_house": return `{"skill":"abandon_house"}  give up your unfinished ${STRUCTURE_NOUNS} for good: it is no longer tracked and its protected area is released; what stands stays`;
    case "list_houses": return `{"skill":"list_houses","family":"<family>"}  read the houses of a family you know, your own too (one line each: size, floors, blocks, main materials, what its first stage takes, description); each line ends with the step that builds it`;
    case "wait": return `{"skill":"wait","seconds":<5-60>,"for":"<username>"}  stand still until that player has moved, at most that long: when a result says a player must move first (out of a cell you build in)`;
    case "set_home": return `{"skill":"set_home"}  make the house of yours you stand in (or the nearest within ${SET_HOME_RANGE} blocks) your home: the house your situation calls home, where improve_house works first`;
    // Offered only with a claim to make (`claimOffered`), its line then naming the doors.
    case "claim_house": return claimUsage([]);
    case "light_zone": return `{"skill":"light_zone","zone":"interior"}  put light blocks you carry on the floor of your home's room; "zone":"area" does the ground around your home and your areas near it; "block" picks which you carry`;
    case "use_on": return `{"skill":"use_on","animal":"<id>","item":"<id>"}  use a carried item on grown ones of that kind near you; what you get back is yours`;
    // Shown only when a kind near is breedable and no situation event decides (`offersBreed`); it names no aim and no amount (spec 2026-12-14-animal-breeding D3).
    case "breed": return `{"skill":"breed","animal":"<id>"}  feed two grown ones of that kind their food: a baby comes; add "in":"pen" to feed the two inside your pen (two grown there), else the two near you`;
    // One form per `do` (plan 2026-12-19-animal-farm-pen-a4 f2; the words of plan 2026-12-14-animal-farm-pen a8, the cull of herd e5, the bring of capture b6); `release` stays out. The prompt shows it only with a home (`offersPen`); its tests pin the length.
    case "pen": return `{"skill":"pen","do":"build","size":<${PEN_SIZES.min}-${PEN_SIZES.max}>,"beside":"<plot>","side":"<direction>"}  build (or mend and shut) your pen touching your land, at a place of the room line ("beside" its plot, "side" its direction; none: its first), from fences and ${NEW_PEN_GATES} gates you carry ("animal":"<id>": the pen for that kind only); {"skill":"pen","do":"bring","animal":"<id>"}  bring leads in that kind near you, its food held; {"skill":"pen","do":"cull","animal":"<id>","keep":<n>}  cull kills its grown ones beyond keep`;
    case "fight_player": return`{"skill":"fight_player","player":"<name>","stop_when":{"target_farther_than":<${FIGHT_FARTHER_MIN}-${FIGHT_FARTHER_MAX}>,"my_health_at_most":<0-20>,"target_health_at_most":<0-20>,"hits_landed":<n>,"game_seconds":<1-${FIGHT_SECONDS_MAX}>}}  fight that player or bot (it walks up first if they are within ${FIGHT_FARTHER_MAX} blocks) until the first stop you set holds, or one of you dies, runs out of reach or you call it off; every stop is optional; your health floor (set_survival_policy engage_min_health) comes first; they stay marked afterwards (if they hit you, you hit back) until call_off_fight`;
    case "call_off_fight": return `{"skill":"call_off_fight","player":"<name>"}  stop fighting that player and drop the mark: a later hit from them only tells you`;
    // Offered only to a member with a stretch to build (`offeredLines`, plan 2026-12-23-collab-s5-walls Task 16).
    case "wall": return 'Wall: {"skill":"wall","stretch":"<id>","block":"<block id>"} builds or mends one stretch; a gate takes "gate".';
  }
}

/** The approved short usage keeps three health thresholds and weapon preference; results retain full facts. */
function stanceUsage({ name, combat }: CombatStance): string {
  const facts = [
    typeof combat.engage_min_health === "number" ? `pursue ${combat.engage_min_health}+` : null,
    typeof combat.critical_health === "number" ? `cover below ${combat.critical_health}` : null,
    typeof combat.recover_to_health === "number" ? `heal to ${combat.recover_to_health}` : null,
    typeof combat.prefer_ranged === "boolean" ? combat.prefer_ranged ? "bow with arrows, else up close" : "up close" : null,
  ].filter((fact) => fact !== null);
  return `${name} = ${facts.length ? facts.join(", ") : Object.keys(combat).length ? "custom settings (full facts on choice)" : "runtime defaults"}`;
}

/**
 * What a step does, amounts aside: its skill and what it is about, so "craft 3 cooked_beef" and "craft 6 cooked_beef"
 * are the same step, and a list's order does not matter.
 */
export function stepKey(step: Step): string {
  // `say` is free model text (ask_chest's whisper): a reworded ask is the same step, as a recount is.
  const amounts = new Set(["count", "chunks", "distance", "say"]);
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((entry) => JSON.stringify(canonical(entry))).sort();
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !amounts.has(key)).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]));
  };
  return JSON.stringify(canonical(step));
}

/**
 * The items a step is out to obtain, with how many: what `get_items`, `hunt` and `craft_item` name. The other steps name
 * no item (a block is not its drop) or have progress checks of their own in the runtime action they run.
 */
export function targetItems(step: Step): readonly { readonly item: string; readonly count: number }[] {
  switch (step.skill) {
    case "get_items": return step.items;
    case "hunt": return [{ item: step.drop, count: step.count }];
    case "craft_item": return [{ item: step.item, count: step.count }];
    default: return [];
  }
}

/** The items one bot asks another for, as its steps and their results say them: `3 bread and 2 oak_log`. */
export function describeItemList(items: readonly { readonly item: string; readonly count: number }[]): string {
  return items.map(({ count, item }) => `${count} ${item}`).join(" and ");
}

const BUILD_AS_WORDS: Readonly<Record<BuildAs, string>> = { warehouse: "the village warehouse", free: "a free house" };

/** Who or what a built house is for, as {@link describeStep} says it. */
function describeBuildFor({ as, own, for: player }: Extract<Step, { skill: "build" }>): string {
  if (as !== undefined) return ` as ${BUILD_AS_WORDS[as]}`;
  if (own === true) return " for yourself";
  return player === undefined ? "" : ` for ${player}`;
}

/** One line for logs and prompts, e.g. `collect 5 oak_log`; a step that sets `ignore_claims` says so. */
export function describeStep(step: Step): string {
  return "ignore_claims" in step && step.ignore_claims === true ? `${stepWords(step)}, over others' sign claims` : stepWords(step);
}
/** The words of a step for {@link describeStep}, without its claims note. */
function stepWords(step: Step): string {
  switch (step.skill) {
    case "follow_player": return `follow ${step.player} at ${step.distance} blocks`;
    case "go_to_player": return `go to ${step.player}`;
    case "go_to": return step.y === undefined ? `go to ${step.x} ${step.z}` : `go to ${step.x} ${step.y} ${step.z}`;
    case "recover_items": return step.x === undefined || step.z === undefined ? "recover your things" : `recover your things at ${step.x} ${step.z}`;
    case "explore": return `explore ${step.chunks} chunks ${step.toward}${step.for === undefined ? "" : ` for ${step.for}`}`;
    case "collect_block": return `collect ${step.count} ${step.block}`;
    case "give_item": return `give ${step.count} ${step.item} to ${step.player}`;
    case "ask_chest": return step.op === "put" ? `ask ${step.owner} to keep ${describeItemList(step.items)} in their chest` : `ask ${step.owner} for ${describeItemList(step.items)} out of their chest`;
    case "ask_help": return step.items === undefined ? "stop asking the village for help" : `ask the village for ${describeItemList(step.items)}`;
    case "move_things": return "carry my things from my old house home";
    case "drop_item": return `drop ${dropEntries(step).map((entry) => `${entry.count ?? "all"} ${entry.item}`).join(", ")}`;
    case "store_items": return `store ${step.items.map((entry) => `${entry.count ?? "all"} ${entry.item}`).join(", ")} ${step.to === "warehouse" ? "in the shared warehouse" : "at home"}`;
    case "craft_item": return `craft ${step.count} ${step.item}`;
    case "get_items": return `get ${describeMaterials(step.items)}`;
    case "eat": return `eat ${step.food}`;
    case "equip": return `equip ${step.best ? "best" : step.item}`;
    case "sleep": return step.home === true ? "sleep at home" : "sleep";
    case "dig_shelter": return step.home === true ? (step.minutes === undefined ? "shut yourself in your small home until day" : `shut yourself in your small home (${step.minutes} min)`) : step.minutes === undefined ? "dig in and wait for the day" : `dig in and wait for the day (${step.minutes} min if begun by day)`;
    case "combat_stance": return `combat stance ${step.stance}`;
    case "hunt": return `hunt ${step.mob} for ${step.count} ${step.drop}`;
    case "level_area": return `level ${step.markers !== undefined ? `the zone between the ${step.markers} markers` : step.around !== undefined ? `${step.radius} blocks around ${step.around}` : `${step.x1} ${step.z1} to ${step.x2} ${step.z2}`}${step.y === undefined ? "" : ` at y ${step.y}`}${step.fill === undefined ? "" : `, filled with ${step.fill}`}`;
    case "protect_area": return `protect ${saidText(step.label, 80)} (around ${saidName(step.player)})`;
    case "release_area": return `release area #${step.area}`;
    case "breed": return `breed ${step.animal}${step.food === undefined ? "" : ` with ${step.food}`}${step.in === "pen" ? " in the pen" : ""}`;
    case "farm": {
      const parts = [...(step.size === undefined ? [] : [`${step.size}x${step.size}`]), ...(step.grow === false ? ["only tend"] : [])];
      return `farm ${step.crop ?? "the crop it has"}${parts.length === 0 ? "" : ` (${parts.join(", ")})`}${describePlace(step)}`;
    }
    case "build": return `build ${step.template === undefined ? `a ${step.size ?? "small"}` : `the ${step.template}`} ${step.structure}${step.x === undefined || step.y === undefined || step.z === undefined ? "" : ` at ${step.x} ${step.y} ${step.z}`}${describeMaterialChoice(step.materials)}${describeBuildFor(step)}${describePlace(step)}`;
    case "improve_house": return `improve your house${step.roles === undefined ? "" : ` (${step.roles.join(", ")})`}`;
    case "abandon_house": return `give up your unfinished ${STRUCTURE_NOUNS}`;
    case "list_houses": return `look up the houses of the family ${JSON.stringify(step.family)}`;
    case "wait": return step.for === undefined ? `wait up to ${step.seconds} s` : `wait up to ${step.seconds} s for ${step.for} to move`;
    case "set_home": return "make this house your home";
    case "claim_house": return `claim the free house at ${step.x} ${step.y} ${step.z}`;
    case "light_zone": return `light your home's ${step.zone === "interior" ? "inside" : "area"}${step.block === undefined ? "" : ` with ${step.block}`}`;
    case "use_on": return `use ${step.item} on ${step.animal}`;
    case "pen": return step.do === "release" ? `release your ${step.animal === undefined ? "" : `${step.animal} `}pen` : step.do === "bring" ? `pen bring ${step.animal}` : step.do === "cull" ? `pen cull ${step.animal}${step.keep === undefined ? "" : ` keep ${step.keep}`}` : `pen build size ${step.size}${step.animal === undefined ? "" : ` animal ${step.animal}`}${describePlace(step)}`;
    case "fight_player": return `fight ${step.player} until ${describeStops(step.stop_when)}`;
    case "call_off_fight": return `call off the fight with ${step.player}`;
    case "wall": return step.take_down === true ? `take down the old wall ${step.stretch}` : step.gate === undefined ? `build the wall stretch ${step.stretch} with ${step.block}` : `put ${step.gate} in ${step.stretch}`;
  }
}

/** ` beside home east` for the place a farm or a pen names; nothing without. */
function describePlace(place: { readonly beside?: string | undefined; readonly side?: PlotSide | undefined }): string {
  return `${place.beside === undefined ? "" : ` beside ${cutText(place.beside, 96)}`}${place.side === undefined ? "" : ` ${place.side}`}`;
}

/** The stops a fight step sets, as the field names with their numbers; the fight's own ends when it sets none. */
function describeStops(stops: z.infer<typeof stopWhen> | undefined): string {
  const set = Object.entries(stops ?? {});
  return set.length === 0 ? "one of you dies, runs out of reach or you call it off" : `the first stop holds (${set.map(([name, value]) => `${name} ${String(value)}`).join(", ")})`;
}

/** ` with wall dirt, roof dirt` for the roles a build step gives other blocks; nothing without. */
function describeMaterialChoice(materials: Partial<Record<(typeof BUILD_ROLES)[number], string>> | undefined): string {
  const entries = Object.entries(materials ?? {});
  return entries.length === 0 ? "" : ` with ${entries.map(([role, block]) => `${role} ${block}`).join(", ")}`;
}
