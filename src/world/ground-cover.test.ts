import assert from "node:assert/strict";
import test from "node:test";
import { tagsOf } from "./block-tags.js";
import { isGroundCoverTags } from "./ground-cover.js";

test("ground cover is what the game tags replaceable or a flower, never a sapling", () => {
  for (const block of ["short_grass", "snow", "dandelion", "poppy"]) assert.equal(isGroundCoverTags(tagsOf(block, "1.21.4")), true, block);
  for (const block of ["oak_sapling", "mangrove_propagule", "torch", "oak_sign", "wheat", "dirt"]) assert.equal(isGroundCoverTags(tagsOf(block, "1.21.4")), false, block);
  assert.equal(isGroundCoverTags([]), false, "a block with no shipped tag is left");
});
