import test from "node:test";
import assert from "node:assert/strict";
import { activeMenuCategories, menuCanonicalName } from "../lib/premiumMenus.js";

const make = (category, desc, extra = {}) => ({ handler: () => {}, category, desc, ...extra });

test("GROUP menu hides alias-style duplicates but lists the primary command", () => {
  const commands = new Map();
  const aliases = new Map();
  // Many entries carry canonical === their own name; the menu map must still win.
  commands.set("close", make("GROUP", "Close group, optional timer", { canonical: "close" }));
  commands.set("closetime", make("GROUP", "Close group after N minutes", { canonical: "closetime" }));
  commands.set("open", make("GROUP", "Open group, optional timer"));
  commands.set("opentime", make("GROUP", "Open group after N minutes"));
  commands.set("msgs", make("GROUP", "Show message counts in this group"));
  commands.set("listmessages", make("GROUP", "Message count per member"));
  commands.set("bancmd", make("GROUP", "Ban/unban commands in group"));
  commands.set("bancmds", make("GROUP", "List all group-banned members", { canonical: "bancmds" }));
  commands.set("groupinfo", make("INFO", "Group info"));
  commands.set("group", make("GROUP", "Group info short"));
  commands.set("kick", make("GROUP", "Kick member"));

  const cats = activeMenuCategories(commands, aliases, [], { owner: true, group: true });
  const group = cats.find(c => c.name === "GROUP").cmds;
  const info = cats.find(c => c.name === "INFO").cmds;
  assert.deepEqual(group.sort(), ["bancmd", "close", "kick", "msgs", "open"]);
  assert.deepEqual(info, ["groupinfo"]);
  // Hidden names are untouched in the registry, so they still run when typed.
  for (const n of ["closetime", "opentime", "listmessages", "bancmds", "group"]) {
    assert.equal(typeof commands.get(n).handler, "function");
  }
});

test("menu alias falls back to its own name when the primary is not registered", () => {
  const commands = new Map([["closetime", make("GROUP", "Close group after N minutes")]]);
  assert.equal(menuCanonicalName("closetime", commands.get("closetime"), commands), "closetime");
  const cats = activeMenuCategories(commands, new Map(), [], { owner: true, group: true });
  assert.deepEqual(cats.find(c => c.name === "GROUP").cmds, ["closetime"]);
});
