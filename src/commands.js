import { compact, normalizeHandle } from "./utils.js";

export const CommandKind = Object.freeze({
  OPINION: "opinion",
  SPLIT: "split",
  EDIT_ISSUE: "edit_issue",
  APPLY: "apply",
  GO: "go"
});

function stripAgentMention(body, agentHandle) {
  const mentionPattern = new RegExp(`@${agentHandle}\\b`, "ig");
  return body.replace(mentionPattern, "").trim();
}

function startsWithCommand(text) {
  return /^\/(opinion|review|split|edit|edit-issue|apply|go)\b/i.test(text);
}

function isAddressedToAgent(body, agentHandle) {
  const handle = normalizeHandle(agentHandle);
  const mentionPattern = new RegExp(`@${handle}\\b`, "i");
  return mentionPattern.test(body) || startsWithCommand(body.trim());
}

function detectCommandKind(text) {
  const normalized = text.toLowerCase();

  if (/(^|\s)\/go\b/.test(normalized)) {
    return CommandKind.GO;
  }

  if (/(^|\s)\/apply\b/.test(normalized)) {
    return CommandKind.APPLY;
  }

  if (/(^|\s)\/edit(-issue)?\b/.test(normalized) || /\b(edit|update|rewrite)\s+issue\b/.test(normalized)) {
    return CommandKind.EDIT_ISSUE;
  }

  if (
    /(^|\s)\/split\b/.test(normalized) ||
    /\b(create|generate|break down|split)\s+(sub[- ]?issues?|tasks?)\b/.test(normalized)
  ) {
    return CommandKind.SPLIT;
  }

  return CommandKind.OPINION;
}

function extractEditInstruction(text) {
  const match = text.match(/(?:\/edit(?:-issue)?|(?:edit|update|rewrite)\s+issue)\s*:?\s*([\s\S]*)/i);
  if (!match) {
    return "";
  }

  return compact(match[1]);
}

function parseCheckedSelections(text) {
  const lines = String(text || "").split(/\r?\n/);
  const selections = [];

  for (const line of lines) {
    const match = line.match(/^\s*[-*]\s*\[(x|X)\]\s*\(([^)]+)\)(?:\s|$)/);
    if (!match) {
      continue;
    }

    selections.push({
      optionId: compact(match[2]).toUpperCase()
    });
  }

  return selections;
}

function parseInlineSelectionIds(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*[-*]\s*\[[ xX]\]/.test(line))
    .map((line) => line.replace(/\/apply\b/ig, " "));
  const matches = lines.join(" ").match(/\b([OS]\d+)\b/gi) || [];
  const seen = new Set();
  const ids = [];

  for (const rawId of matches) {
    const id = compact(rawId).toUpperCase();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }

  return ids;
}

export function parseAgentCommand(commentBody, agentHandle) {
  const body = compact(commentBody);
  if (!body) {
    return null;
  }

  if (!isAddressedToAgent(body, agentHandle)) {
    return null;
  }

  const stripped = stripAgentMention(body, normalizeHandle(agentHandle));
  const kind = detectCommandKind(stripped);

  return {
    kind,
    raw: body,
    content: stripped,
    editInstruction: kind === CommandKind.EDIT_ISSUE ? extractEditInstruction(stripped) : "",
    checkedSelections: parseCheckedSelections(body),
    inlineSelectionIds: kind === CommandKind.APPLY ? parseInlineSelectionIds(stripped) : []
  };
}
