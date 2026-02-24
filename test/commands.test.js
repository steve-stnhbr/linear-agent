import test from "node:test";
import assert from "node:assert/strict";
import { CommandKind, parseAgentCommand } from "../src/commands.js";

test("returns null when comment does not address the agent", () => {
  const parsed = parseAgentCommand("Can someone review this?", "issue-bot");
  assert.equal(parsed, null);
});

test("defaults to opinion when mentioned without specific action", () => {
  const parsed = parseAgentCommand("@issue-bot please give an opinion", "issue-bot");
  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.OPINION);
});

test("detects split command", () => {
  const parsed = parseAgentCommand("@issue-bot create subissues for frontend and backend", "issue-bot");
  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.SPLIT);
});

test("does not infer split without an explicit create/split action", () => {
  const parsed = parseAgentCommand("@issue-bot opinion on whether subissues are needed", "issue-bot");
  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.OPINION);
});

test("detects explicit edit command and extracts instruction", () => {
  const parsed = parseAgentCommand("/edit issue: tighten acceptance criteria and clarify rollout", "issue-bot");
  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.EDIT_ISSUE);
  assert.match(parsed.editInstruction, /acceptance criteria/i);
});

test("detects apply command and parses checked checkbox selections", () => {
  const parsed = parseAgentCommand(`
@issue-bot /apply
- [x] (O1) Choose event-sourced model
- [ ] (O2) Choose request-response model
- [X] (S2) Backend API work
  `, "issue-bot");

  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.APPLY);
  assert.deepEqual(parsed.checkedSelections, [
    { optionId: "O1" },
    { optionId: "S2" }
  ]);
  assert.deepEqual(parsed.inlineSelectionIds, []);
});

test("parses inline apply IDs without checkbox lines", () => {
  const parsed = parseAgentCommand("@issue-bot /apply o3 s1", "issue-bot");
  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.APPLY);
  assert.deepEqual(parsed.inlineSelectionIds, ["O3", "S1"]);
});

test("detects go command", () => {
  const parsed = parseAgentCommand("@issue-bot /go", "issue-bot");
  assert.ok(parsed);
  assert.equal(parsed.kind, CommandKind.GO);
});
