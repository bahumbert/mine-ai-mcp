// Tests which kick values the server sends that no retry can change (the name in use, banned, not whitelisted).
import assert from "node:assert/strict";
import { test } from "node:test";
import { finalRefusal } from "./lost-connection.js";

// The raw `kicked` values of the vanilla 1.21.4 and Paper 1.21.4 servers we ship, copied as measured on 2026-12-27
// (`knowledge/facts/launcher-chat-commands.md` "Raw kick values"; records in `run-data/2026-12-27-kick-reasons/`).
const compound = (key: string) => ({ type: "compound", value: { translate: { type: "string", value: key } } });

test("each final key is read in each of the three shapes: a JSON string, a plain component, an NBT compound", () => {
  const keys: ReadonlyArray<readonly [string, "name_in_use" | "banned" | "not_whitelisted"]> = [
    ["duplicate_login", "name_in_use"],
    ["not_whitelisted", "not_whitelisted"],
    ["banned", "banned"],
    ["ip_banned", "banned"],
  ];
  for (const [name, final] of keys) {
    const key = `multiplayer.disconnect.${name}`;
    for (const kick of [JSON.stringify({ translate: key }), { translate: key }, compound(key)]) {
      assert.equal(finalRefusal(kick), final, JSON.stringify(kick));
    }
  }
});

test("a ban at the login, as a JSON string of a translation, is a ban; so is an IP ban at the login", () => {
  assert.equal(
    finalRefusal('{"translate":"multiplayer.disconnect.banned.reason","with":["Banned by an operator."]}'),
    "banned",
  );
  assert.equal(
    finalRefusal('{"translate":"multiplayer.disconnect.banned_ip.reason","with":["Banned by an operator."]}'),
    "banned",
  );
});

test("Paper's plain-words refusals and a stop give no final refusal: no text is matched", () => {
  // Paper's whitelist answer is a JSON string of a plain string (the quote characters are in the value).
  assert.equal(finalRefusal('"You are not whitelisted on this server!"'), null);
  assert.equal(finalRefusal({ type: "string", value: "Server closed" }), null);
});

test("a server stop, an idle kick and words from /kick give no final refusal (mutant: any key is banned)", () => {
  assert.equal(finalRefusal({ type: "compound", value: { translate: { type: "string", value: "multiplayer.disconnect.server_shutdown" } } }), null);
  assert.equal(finalRefusal({ translate: "multiplayer.disconnect.idling" }), null);
  assert.equal(finalRefusal({ type: "string", value: "go away" }), null);
  assert.equal(finalRefusal("go away"), null);
  assert.equal(finalRefusal(undefined), null);
});
