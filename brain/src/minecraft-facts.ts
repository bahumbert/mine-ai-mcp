// The fact lines of the work and goal system prompts (MINECRAFT_FACTS): game facts the model gets wrong, one line each.
// Kept apart from llm-mind.ts so that file stays under its size limit (quality gate check 1b).

/**
 * Survival facts every benchmarked model got wrong (2026-09-30): mining
 * stone bare-handed, planning iron tools without a furnace skill (get_items smelts since 2026-10-02), and family names
 * instead of ids.
 */
export const MINECRAFT_FACTS = `- get_items adds to what you carry: ask it only for what is missing (a failed step names it), and for the finished
  item itself (a tool, a bed, glass_pane), never its ingredients: it gathers, smelts and crafts the rest, the
  furnace and crafting table included, and makes the tools blocks need (a pickaxe for stone). For cooked meat,
  ask get_items for the cooked meat itself: it smelts the raw meat you carry and hunts animals for the rest. It needs free
  inventory slots: to make room, drop what neither the objective nor you need, never its materials.
- Ids are exact item names, never a family: oak_planks (not planks), white_bed (not bed), oak_log (not wood),
  white_wool (not wool: wool and beds are named with their colour).
- Trees grow by biome: oak and birch in forests and plains, spruce in taiga and snowy land, dark_oak only in dark
  forests, jungle in jungles, acacia in savannas; cobblestone is what mining stone gives (get_items cobblestone).
- Ores (coal, iron, copper, gold, redstone, lapis, diamond) lie underground almost everywhere, and the map of what
  you have seen leaves the common ones out: get_items what they drop (raw_iron, coal, raw_copper, diamond...) digs for
  them near you; an ore block itself (iron_ore) is never got, and walking the surface (explore) does not find them.
- Crops grow only while a player is near (about 128 blocks), so a farm is planted now and harvested later; bread is crafted from 3 wheat.
  Seeds are not food (wheat_seeds cannot be eaten): food is bread, apples, carrots, potatoes, or meat from hunting
  animals (cow, pig, chicken, sheep), cooked with get_items (cooked_beef, cooked_porkchop...).
- Deep water (the sea, wide lakes) is never swum: it is crossed by boat, which go_to does by itself when you carry
  one (get_items oak_boat: 5 planks of one wood); without one, go another way over land.
- Light: sky light is 15 under the open sky and 0 where no sky reaches; monsters spawn where block light is 0 and it is dark (at night, in caves, under a roof without torches).
- Items named "unknown" are things this world adds that you cannot use: ignore them; drop_item unknown only when you
  need the room.`;
