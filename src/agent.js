import {
  generateIssueUpdate,
  generateIssueUpdateFromOptionSelections,
  generateOpinionReport,
  generateSubissuePlan,
  generateSubissuesFromReviewSelections
} from "./ai.js";
import { CommandKind, parseAgentCommand } from "./commands.js";
import {
  createComment,
  createIssue,
  fetchComment,
  fetchIssueContext,
  updateComment,
  updateIssue
} from "./linear.js";
import { clearPending, getPending, savePending } from "./pending.js";
import { compact, ensureArray, isLikelyId, truncate } from "./utils.js";

const BOT_COMMENT_TTL_MS = 24 * 60 * 60 * 1000;
const botCommentCache = new Map();

function debugLog(config, message, metadata = null) {
  if (!config?.debug) {
    return;
  }

  if (metadata && typeof metadata === "object") {
    console.log(`[agent][debug] ${message}`, metadata);
    return;
  }

  console.log(`[agent][debug] ${message}`);
}

function pruneBotCommentCache() {
  const now = Date.now();
  for (const [commentId, createdAt] of botCommentCache) {
    if (!createdAt || now - createdAt > BOT_COMMENT_TTL_MS) {
      botCommentCache.delete(commentId);
    }
  }
}

function rememberBotCommentId(commentId) {
  const id = compact(commentId);
  if (!id) {
    return;
  }

  pruneBotCommentCache();
  botCommentCache.set(id, Date.now());
}

function isKnownBotCommentId(commentId) {
  const id = compact(commentId);
  if (!id) {
    return false;
  }

  pruneBotCommentCache();
  return botCommentCache.has(id);
}

function numericSuffix(value, prefix, fallback) {
  const match = String(value || "").match(new RegExp(`^${prefix}(\\d+)$`, "i"));
  if (!match) {
    return fallback;
  }

  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

function normalizeMapLookup(mapObject, value) {
  const target = compact(value).toLowerCase();
  if (!target) {
    return "";
  }

  for (const [key, mappedValue] of Object.entries(mapObject || {})) {
    if (key.toLowerCase() === target) {
      return String(mappedValue);
    }
  }

  return "";
}

function normalizeSentence(value) {
  const text = compact(value);
  if (!text) {
    return "";
  }

  if (/[.!?]\s*$/.test(text)) {
    return text;
  }

  return `${text}.`;
}

function naturalOutcomeText(effect) {
  if (effect === "CREATE_SUBISSUE") {
    return "Choosing this creates a dedicated sub-issue for implementation.";
  }

  return "Choosing this updates the parent issue directly.";
}

function asReply(primaryBody, additionalBodies = []) {
  return {
    primaryBody: compact(primaryBody),
    additionalBodies: ensureArray(additionalBodies).map((value) => compact(value)).filter(Boolean)
  };
}

function normalizeReplyPayload(payload) {
  if (typeof payload === "string") {
    return asReply(payload);
  }

  if (payload && typeof payload === "object" && typeof payload.primaryBody === "string") {
    return asReply(payload.primaryBody, payload.additionalBodies || []);
  }

  return asReply(String(payload || ""));
}

function formatContextualQuestion(question, findings = []) {
  const text = compact(question);
  if (!text) {
    return "";
  }

  if (/\b(context|because|impact|blocks|needed to|required to)\b/i.test(text)) {
    return text;
  }

  const anchor = ensureArray(findings).find((finding) => compact(finding?.title || finding?.problem));
  const anchorText = compact(anchor?.title || anchor?.problem || "implementation scope and acceptance criteria");
  return `${text} Context: this blocks finalizing ${anchorText}.`;
}

function pushOpenQuestions(lines, pendingOpinion) {
  const questions = ensureArray(pendingOpinion?.followUpQuestions).map((value) => compact(value)).filter(Boolean);
  if (questions.length === 0) {
    return;
  }

  lines.push("");
  lines.push("Open questions (with context):");
  for (const question of questions) {
    lines.push(`- ${formatContextualQuestion(question, pendingOpinion?.findings || [])}`);
  }
}

function formatDecisionBlock(finding, index) {
  const lines = [];
  const decisionNumber = numericSuffix(finding?.id, "F", index + 1);
  const heading = finding.title || finding.problem || `Decision ${index + 1}`;
  const context = finding.problem && finding.problem !== finding.title ? finding.problem : "";
  lines.push(`${decisionNumber}. **${heading}**${context ? ` (${context})` : ""}`);

  for (const option of finding.options) {
    const body = normalizeSentence(option.description);
    const outcome = naturalOutcomeText(option.effect);
    lines.push(`- [ ] (${option.id}) **${option.title}**: ${body} ${outcome}`);
  }

  return lines;
}

function formatDecisionReviewReply(issue, pendingOpinion, agentHandle, commentMode = "single", options = {}) {
  const title = options.title || `Opinion for ${issue.identifier}`;
  const intro = options.intro || pendingOpinion.summary || "Reviewed and prepared decision options.";

  if (commentMode === "per_decision") {
    const primaryLines = [
      `### ${title}`,
      "",
      intro,
      "",
      "**Decision List**",
      `Reply with \`@${agentHandle} /apply\` to preview a plan from checked options, or \`@${agentHandle} /apply O1 O2\` to choose IDs directly.`,
      "",
      `Decisions are posted as separate comments below.`,
      ""
    ];

    pushOpenQuestions(primaryLines, pendingOpinion);
    primaryLines.push("");
    primaryLines.push(
      `Reply with \`@${agentHandle} <feedback>\` to refine this decision list, then \`/apply\` to preview execution, then \`/go\` to execute.`
    );

    const decisionBodies = pendingOpinion.findings.map((finding, index) => {
      const decisionNumber = numericSuffix(finding?.id, "F", index + 1);
      const lines = [`### Decision ${decisionNumber}`, ""];
      lines.push(...formatDecisionBlock(finding, index));
      lines.push("");
      return lines.join("\n");
    });

    return asReply(primaryLines.join("\n"), decisionBodies);
  }

  const lines = [
    `### ${title}`,
    "",
    intro,
    "",
    "**Decision List**",
    `Reply with \`@${agentHandle} /apply\` to preview a plan from checked options, or \`@${agentHandle} /apply O1 O2\` to choose IDs directly.`,
    ""
  ];

  for (const [index, finding] of pendingOpinion.findings.entries()) {
    lines.push(...formatDecisionBlock(finding, index));
    lines.push("");
  }

  pushOpenQuestions(lines, pendingOpinion);

  lines.push("");
  lines.push(`Reply with \`@${agentHandle} <feedback>\` to refine this decision list, then \`/apply\` to preview execution, then \`/go\` to execute.`);
  lines.push("");
  return asReply(lines.join("\n"));
}

function formatSubissueProposalReply(issue, plan, proposalItems, agentHandle) {
  const lines = [
    `### Sub-Issue Proposal for ${issue.identifier}`,
    "",
    plan.overview || "Generated a decomposition plan.",
    "",
    `Reply with \`@${agentHandle} /apply\` to preview a plan from checked items, or \`@${agentHandle} /apply S1 S2\` to choose IDs directly.`,
    ""
  ];

  if (proposalItems.length === 0) {
    lines.push("- No sub-issues were proposed.");
  } else {
    for (const item of proposalItems) {
      const details = [];
      if (item.teamHint) {
        details.push(`team: ${item.teamHint}`);
      }
      if (item.assigneeHint) {
        details.push(`assignee: ${item.assigneeHint}`);
      }

      const suffix = details.length ? ` (${details.join(", ")})` : "";
      lines.push(`- [ ] (${item.id}) ${item.title}${suffix}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatApplyPlanReply(issue, applyPlan, agentHandle) {
  const lines = [
    `### Execution Plan for ${issue.identifier}`,
    "",
    "- Clarity check: all currently identified decision points are resolved."
  ];

  if (applyPlan.type === "split") {
    lines.push("- Planned operation: create selected sub-issues.");
    if (applyPlan.selectedItems.length > 0) {
      lines.push("- Sub-issues to create:");
      for (const item of applyPlan.selectedItems) {
        lines.push(`  - (${item.id}) ${item.title}`);
      }
    } else {
      lines.push("- No sub-issues selected.");
    }
    lines.push("- Parent issue: no direct edits.");
  } else {
    lines.push("- Selected decisions:");
    if (applyPlan.selectedOptions.length > 0) {
      for (const option of applyPlan.selectedOptions) {
        lines.push(`  - (${option.id}) ${option.title}`);
      }
    } else {
      lines.push("  - No decision options selected.");
    }

    if (applyPlan.proposedIssueUpdate) {
      lines.push("- Planned parent issue update:");
      lines.push(`  - Proposed title: ${applyPlan.proposedIssueUpdate.title}`);
      if (applyPlan.proposedIssueUpdate.changeSummary) {
        lines.push(`  - ${applyPlan.proposedIssueUpdate.changeSummary}`);
      }
      lines.push("  - `/go` will finalize this into a fully structured, implementation-ready issue using issue-authoring best practices.");
    } else {
      lines.push("- Planned parent issue update: none.");
    }

    if (applyPlan.subissueDefinitions.length > 0) {
      lines.push("- Planned sub-issues:");
      for (const definition of applyPlan.subissueDefinitions) {
        lines.push(`  - ${definition.title}`);
      }
    }
  }

  if (applyPlan.warnings.length > 0) {
    lines.push("- Warnings:");
    for (const warning of applyPlan.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  lines.push("");
  lines.push(`Run \`@${agentHandle} /go\` to execute this plan.`);
  lines.push("");
  return lines.join("\n");
}

function formatSplitApplyReply(issue, selectedItems, createdIssues, dryRun, warnings = []) {
  const lines = [
    `### Sub-Issue Apply Result for ${issue.identifier}`,
    "",
    "- Selected:"
  ];

  if (selectedItems.length === 0) {
    lines.push("  - No valid checked sub-issue items found.");
  } else {
    for (const item of selectedItems) {
      lines.push(`  - (${item.id}) ${item.title}`);
    }
  }

  if (createdIssues.length > 0) {
    if (dryRun) {
      lines.push("- Dry run enabled. Would create:");
      for (const created of createdIssues) {
        lines.push(`  - ${created.title}`);
      }
    } else {
      lines.push("- Created sub-issues:");
      for (const created of createdIssues) {
        lines.push(`  - [${created.identifier}](${created.url}) ${created.title}`);
      }
    }
  }

  if (warnings.length > 0) {
    lines.push("- Warnings:");
    for (const warning of warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatOpinionApplyReply(
  issue,
  selectedOptions,
  updateOutcome,
  createdIssues,
  dryRun,
  warnings = [],
  remainingReview = null,
  agentHandle = "issue-bot"
) {
  const lines = [
    `### Apply Result for ${issue.identifier}`,
    "",
    "- Selected decisions:"
  ];

  if (selectedOptions.length === 0) {
    lines.push("  - No valid checked decisions found.");
  } else {
    for (const option of selectedOptions) {
      lines.push(`  - (${option.id}) ${option.title}`);
    }
  }

  if (updateOutcome) {
    lines.push("");
    lines.push(`- Parent issue ${dryRun ? "would be updated" : "updated"}:`);
    lines.push(`  - [${updateOutcome.issue.identifier}](${updateOutcome.issue.url}) ${updateOutcome.issue.title}`);
    if (updateOutcome.changeSummary) {
      lines.push(`  - ${updateOutcome.changeSummary}`);
    }
  } else {
    lines.push("");
    lines.push("- Parent issue unchanged from this apply set.");
  }

  if (createdIssues.length > 0) {
    lines.push("");
    if (dryRun) {
      lines.push("- Dry run enabled. Would create sub-issues:");
      for (const created of createdIssues) {
        lines.push(`  - ${created.title}`);
      }
    } else {
      lines.push("- Created sub-issues:");
      for (const created of createdIssues) {
        lines.push(`  - [${created.identifier}](${created.url}) ${created.title}`);
      }
    }
  }

  if (warnings.length > 0) {
    lines.push("");
    lines.push("- Warnings:");
    for (const warning of warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  if (remainingReview && remainingReview.findings?.length > 0) {
    lines.push("");
    lines.push("### Remaining Decisions");
    lines.push("");
    lines.push(
      remainingReview.summary ||
      "After applying your selections, additional conflicts or uncertainties still need decisions."
    );
    lines.push("");

    for (const [index, finding] of remainingReview.findings.entries()) {
      const decisionNumber = numericSuffix(finding?.id, "F", index + 1);
      const heading = finding.title || finding.problem || `Decision ${index + 1}`;
      const context = finding.problem && finding.problem !== finding.title ? finding.problem : "";
      lines.push(`${decisionNumber}. **${heading}**${context ? ` (${context})` : ""}`);

      for (const option of finding.options) {
        const body = normalizeSentence(option.description);
        const outcome = naturalOutcomeText(option.effect);
        lines.push(`- [ ] (${option.id}) **${option.title}**: ${body} ${outcome}`);
      }
      lines.push("");
    }

    pushOpenQuestions(lines, remainingReview);
    lines.push("");

    lines.push(
      `Reply with \`@${agentHandle} /apply\` to preview the next step (or \`@${agentHandle} /apply O1 O2\` to choose IDs directly).`
    );
  } else {
    lines.push("");
    lines.push("- Post-apply review: no additional unresolved conflicts were detected.");
  }

  lines.push("");
  return lines.join("\n");
}

function formatIssueEditReply(issue, updatedIssue, changeSummary, dryRun) {
  const lines = [
    `### Issue Update ${dryRun ? "(Dry Run)" : "Applied"} for ${issue.identifier}`,
    "",
    changeSummary || "Updated title/description based on your instruction.",
    ""
  ];

  if (updatedIssue) {
    lines.push(`- Issue: [${updatedIssue.identifier}](${updatedIssue.url})`);
    lines.push(`- Title: ${updatedIssue.title}`);
  }

  lines.push("");
  return lines.join("\n");
}

function formatErrorReply(issueIdentifier, error) {
  return [
    `### Agent Error ${issueIdentifier ? `for ${issueIdentifier}` : ""}`.trim(),
    "",
    `I couldn't complete this request: ${truncate(error?.message || String(error), 700)}`
  ].join("\n");
}

function sanitizeStreamingPreview(value) {
  return compact(value).replace(/```/g, "` ` `");
}

function formatThinkingBody(issueIdentifier, message, streamPreview = "") {
  const lines = [
    `### Working on ${issueIdentifier || "request"}`,
    "",
    "_Thinking..._",
    "",
    message || "Processing"
  ];

  if (streamPreview) {
    lines.push("");
    lines.push("Live model draft (raw):");
    lines.push("```text");
    lines.push(streamPreview);
    lines.push("```");
  }

  lines.push("");
  return lines.join("\n");
}

function buildAiRuntime(status, label) {
  return {
    onStreamText: async (text, done) => {
      if (!status || !status.isEnabled || !text) {
        return;
      }

      const stage = done ? `${label}: finishing` : `${label}: streaming model output`;
      await status.update(stage, {
        preview: text
      });
    }
  };
}

function resolveTeamIdForSubissue(config, teamHint, defaultTeamId) {
  if (isLikelyId(teamHint)) {
    return teamHint;
  }

  return normalizeMapLookup(config.teamNameToId, teamHint) || defaultTeamId;
}

function resolveAssigneeIdForSubissue(config, assigneeHint) {
  if (isLikelyId(assigneeHint)) {
    return assigneeHint;
  }

  return normalizeMapLookup(config.assigneeNameToId, assigneeHint);
}

function normalizeSelectionIds(checkedSelections, inlineSelectionIds = []) {
  const seen = new Set();
  const ids = [];
  for (const item of checkedSelections || []) {
    const optionId = compact(item.optionId).toUpperCase();
    if (!optionId || seen.has(optionId)) {
      continue;
    }
    seen.add(optionId);
    ids.push(optionId);
  }

  for (const inlineId of inlineSelectionIds || []) {
    const optionId = compact(inlineId).toUpperCase();
    if (!optionId || seen.has(optionId)) {
      continue;
    }
    seen.add(optionId);
    ids.push(optionId);
  }

  return ids;
}

function extractCheckedIdsFromCommentBody(body, idPrefixPattern = /^[OS]\d+$/i) {
  const lines = String(body || "").split(/\r?\n/);
  const ids = [];
  const seen = new Set();

  for (const line of lines) {
    const match = line.match(/^\s*[-*]\s*\[(x|X)\]\s*\(([^)]+)\)(?:\s|$)/);
    if (!match) {
      continue;
    }

    const id = compact(match[2]).toUpperCase();
    if (!id || seen.has(id) || (idPrefixPattern && !idPrefixPattern.test(id))) {
      continue;
    }

    seen.add(id);
    ids.push(id);
  }

  return ids;
}

function getDirectReplyParentId(eventData) {
  return compact(eventData?.id);
}

async function resolveThreadRootParentId(config, eventData) {
  const candidateParent = compact(eventData?.parent?.id) || compact(eventData?.parentId);
  if (!candidateParent) {
    return compact(eventData?.id);
  }

  let rootParentId = candidateParent;
  const visited = new Set();
  for (let depth = 0; depth < 8 && rootParentId; depth += 1) {
    if (visited.has(rootParentId)) {
      break;
    }
    visited.add(rootParentId);

    try {
      const parent = await fetchComment(config, rootParentId);
      const nextParentId = compact(parent?.parent?.id);
      if (!nextParentId) {
        return rootParentId;
      }
      rootParentId = nextParentId;
    } catch {
      return candidateParent;
    }
  }

  return rootParentId || candidateParent;
}

function normalizeOpinionPending(report, sourceCommentId, settings = {}) {
  const allowEmpty = Boolean(settings.allowEmpty);
  const startFindingNumber = Math.max(1, Number.parseInt(settings.startFindingNumber || "1", 10) || 1);
  const startOptionNumber = Math.max(1, Number.parseInt(settings.startOptionNumber || "1", 10) || 1);
  let nextFindingNumber = startFindingNumber;
  let nextOptionNumber = startOptionNumber;
  const findings = [];
  const options = [];

  for (const finding of ensureArray(report.findings)) {
    const findingId = `F${nextFindingNumber++}`;
    const normalizedFinding = {
      id: findingId,
      category: compact(finding.category),
      title: compact(finding.title),
      problem: compact(finding.problem),
      options: []
    };

    for (const rawOption of ensureArray(finding.options)) {
      const option = {
        id: `O${nextOptionNumber++}`,
        findingId,
        findingTitle: normalizedFinding.title,
        problem: normalizedFinding.problem,
        title: compact(rawOption.title),
        description: compact(rawOption.description),
        effect: compact(rawOption.effect) === "CREATE_SUBISSUE" ? "CREATE_SUBISSUE" : "EDIT_ISSUE",
        subissueTitle: compact(rawOption.subissueTitle),
        subissueDescription: compact(rawOption.subissueDescription),
        teamHint: compact(rawOption.teamHint),
        assigneeHint: compact(rawOption.assigneeHint)
      };

      if (!option.title || !option.description) {
        continue;
      }

      normalizedFinding.options.push(option);
      options.push(option);
    }

    if (normalizedFinding.options.length > 0) {
      findings.push(normalizedFinding);
    }
  }

  if (options.length === 0 && !allowEmpty) {
    const fallbackOption = {
      id: `O${nextOptionNumber++}`,
      findingId: `F${nextFindingNumber}`,
      findingTitle: "Issue scope remains ambiguous",
      problem: "Issue scope remains ambiguous",
      title: "Define explicit acceptance criteria in the parent issue",
      description: "Clarify expected behavior, edge cases, and rollout constraints so implementation has a clear target",
      effect: "EDIT_ISSUE",
      subissueTitle: "",
      subissueDescription: "",
      teamHint: "",
      assigneeHint: ""
    };

    findings.push({
      id: `F${nextFindingNumber++}`,
      category: "ambiguity",
      title: "Issue scope remains ambiguous",
      problem: "Issue scope remains ambiguous",
      options: [fallbackOption]
    });
    options.push(fallbackOption);
  }

  return {
    sourceCommentId,
    sourceCommentIds: sourceCommentId ? [sourceCommentId] : [],
    summary: compact(report.summary),
    followUpQuestions: ensureArray(report.followUpQuestions).map((value) => compact(value)).filter(Boolean),
    findings,
    options,
    nextFindingNumber,
    nextOptionNumber
  };
}

function getDecisionCounter(issueId) {
  const pendingCounter = getPending(issueId, "decisionCounter");
  return {
    nextFindingNumber: Math.max(1, Number.parseInt(pendingCounter?.nextFindingNumber || "1", 10) || 1),
    nextOptionNumber: Math.max(1, Number.parseInt(pendingCounter?.nextOptionNumber || "1", 10) || 1)
  };
}

function saveDecisionCounter(issueId, nextFindingNumber, nextOptionNumber) {
  savePending(issueId, "decisionCounter", {
    nextFindingNumber: Math.max(1, Number.parseInt(nextFindingNumber || "1", 10) || 1),
    nextOptionNumber: Math.max(1, Number.parseInt(nextOptionNumber || "1", 10) || 1)
  });
}

function textKey(value) {
  return compact(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function findingKey(finding) {
  return textKey([finding?.title, finding?.problem].filter(Boolean).join(" :: "));
}

function optionKey(option) {
  return textKey([option?.title, option?.description, option?.effect].filter(Boolean).join(" :: "));
}

function dedupeOpinionPending(pendingOpinion, context = {}) {
  if (!pendingOpinion?.findings?.length) {
    return pendingOpinion;
  }

  const resolvedFindingKeys = new Set(
    ensureArray(context.resolvedFindings).map((item) => findingKey(item)).filter(Boolean)
  );
  const resolvedOptionKeys = new Set(
    ensureArray(context.resolvedOptions).map((item) => optionKey(item)).filter(Boolean)
  );
  const seenFindings = new Set();
  const mergedFindings = [];
  const mergedOptions = [];

  for (const finding of ensureArray(pendingOpinion.findings)) {
    const currentFindingKey = findingKey(finding);
    if (currentFindingKey && seenFindings.has(currentFindingKey)) {
      continue;
    }

    const keptOptions = [];
    const seenOptions = new Set();
    for (const option of ensureArray(finding.options)) {
      const currentOptionKey = optionKey(option);
      if (currentOptionKey) {
        if (seenOptions.has(currentOptionKey)) {
          continue;
        }
        if (resolvedOptionKeys.has(currentOptionKey)) {
          continue;
        }
      }

      if (currentOptionKey) {
        seenOptions.add(currentOptionKey);
      }
      keptOptions.push(option);
      mergedOptions.push(option);
    }

    if (keptOptions.length === 0) {
      continue;
    }

    if (currentFindingKey && resolvedFindingKeys.has(currentFindingKey)) {
      continue;
    }

    if (currentFindingKey) {
      seenFindings.add(currentFindingKey);
    }

    mergedFindings.push({
      ...finding,
      options: keptOptions
    });
  }

  return {
    ...pendingOpinion,
    findings: mergedFindings,
    options: mergedOptions
  };
}

function getOpinionSourceIds(pendingOpinion) {
  return [
    ...(pendingOpinion?.sourceCommentIds || []),
    pendingOpinion?.sourceCommentId || ""
  ]
    .map((value) => compact(value))
    .filter(Boolean);
}

function isLikelyRefinementComment(body) {
  const text = compact(body);
  if (!text) {
    return false;
  }

  const strippedChecks = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*[-*]\s*\[[ xX]\]\s*\([^)]+\)/.test(line))
    .join(" ")
    .trim();

  if (!strippedChecks) {
    return false;
  }

  if (/^(ok|okay|thanks|thank you|thx|done|lgtm)[.! ]*$/i.test(strippedChecks)) {
    return false;
  }

  return /[a-zA-Z]/.test(strippedChecks);
}

async function isCommentInTrackedOpinionThread(config, issueId, eventData) {
  const pendingOpinion = getPending(issueId, "opinion");
  if (!pendingOpinion) {
    return false;
  }

  const trackedSourceIds = new Set(getOpinionSourceIds(pendingOpinion));
  if (trackedSourceIds.size === 0) {
    return false;
  }

  let currentParentId = compact(eventData?.parentId) || compact(eventData?.parent?.id);
  if (!currentParentId) {
    return false;
  }

  const visited = new Set();
  for (let depth = 0; depth < 8 && currentParentId; depth += 1) {
    if (trackedSourceIds.has(currentParentId)) {
      return true;
    }

    if (visited.has(currentParentId)) {
      break;
    }
    visited.add(currentParentId);

    try {
      const parent = await fetchComment(config, currentParentId);
      currentParentId = compact(parent?.parent?.id);
    } catch {
      break;
    }
  }

  return false;
}

function attachSourceCommentIds(issueId, kind, baseCommentId, additionalCommentIds = []) {
  const pending = getPending(issueId, kind);
  if (!pending) {
    return;
  }

  const merged = [
    ...(pending.sourceCommentIds || []),
    pending.sourceCommentId || "",
    baseCommentId || "",
    ...additionalCommentIds
  ]
    .map((value) => compact(value))
    .filter(Boolean);

  const seen = new Set();
  const sourceCommentIds = [];
  for (const value of merged) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    sourceCommentIds.push(value);
  }

  savePending(issueId, kind, {
    ...pending,
    sourceCommentIds,
    sourceCommentId: sourceCommentIds[0] || pending.sourceCommentId || ""
  });
}

async function createThreadReply(config, issueId, parentCommentId, body) {
  const compactBody = compact(body);
  const parentId = compact(parentCommentId);
  const inputVariants = parentId
    ? [
        { parentId, body: compactBody },
        { issueId, parentId, body: compactBody }
      ]
    : [{ issueId, body: compactBody }];
  let lastError = null;

  for (const input of inputVariants) {
    try {
      const created = await createComment(config, input);
      rememberBotCommentId(created?.id);
      debugLog(config, "Created comment reply", {
        commentId: created?.id || "",
        issueId,
        parentId: input.parentId || "",
        hasIssueId: Boolean(input.issueId)
      });
      return created;
    } catch (error) {
      lastError = error;
      debugLog(config, "Comment reply variant failed", {
        issueId,
        parentId: input.parentId || "",
        hasIssueId: Boolean(input.issueId),
        error: error?.message || String(error)
      });
    }
  }

  throw lastError || new Error("Comment creation failed for all input variants.");
}

function buildParentCandidates(preferredParentId, fallbackParentId) {
  const ordered = [preferredParentId, fallbackParentId]
    .map((value) => compact(value))
    .filter(Boolean);

  const seen = new Set();
  const unique = [];
  for (const value of ordered) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    unique.push(value);
  }

  if (unique.length === 0) {
    unique.push("");
  }

  return unique;
}

function shouldRetryParentError(error) {
  const message = compact(error?.message || String(error)).toLowerCase();
  if (!message) {
    return false;
  }

  return (
    message.includes("incorrect parent") ||
    message.includes("argument validation error") ||
    message.includes("commentcreate returned success=false")
  );
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function createThreadReplyWithParentFallback(
  config,
  issueId,
  parentCandidates,
  body,
  options = {}
) {
  const maxAttemptsPerParent = Math.max(
    1,
    Number.parseInt(options.maxAttemptsPerParent || "4", 10) || 4
  );
  const retryDelayMs = Math.max(20, Number.parseInt(options.retryDelayMs || "180", 10) || 180);
  const allowIssueRootFallback = Boolean(options.allowIssueRootFallback);
  let lastError = null;
  debugLog(config, "Attempting threaded reply", {
    issueId,
    parentCandidates,
    allowIssueRootFallback,
    maxAttemptsPerParent,
    retryDelayMs
  });

  for (const parentId of parentCandidates) {
    for (let attempt = 1; attempt <= maxAttemptsPerParent; attempt += 1) {
      try {
        const created = await createThreadReply(config, issueId, parentId, body);
        debugLog(config, "Threaded reply succeeded", {
          issueId,
          parentId,
          attempt
        });
        return {
          created,
          parentId
        };
      } catch (error) {
        lastError = error;
        const canRetry = shouldRetryParentError(error) && attempt < maxAttemptsPerParent;
        debugLog(config, "Threaded reply attempt failed", {
          issueId,
          parentId,
          attempt,
          canRetry,
          error: error?.message || String(error)
        });
        if (!canRetry) {
          break;
        }
        await sleep(retryDelayMs * attempt);
      }
    }
  }

  if (allowIssueRootFallback && !parentCandidates.includes("")) {
    try {
      const created = await createThreadReply(config, issueId, "", body);
      debugLog(config, "Fell back to issue-root comment", {
        issueId
      });
      return {
        created,
        parentId: ""
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("Failed to create thread reply.");
}

async function updateThreadReply(config, commentId, body) {
  return updateComment(config, commentId, { body: compact(body) });
}

async function createStatusController(
  config,
  issue,
  issueId,
  preferredParentCommentId,
  fallbackParentCommentId = ""
) {
  const parentCandidates = buildParentCandidates(preferredParentCommentId, fallbackParentCommentId);
  debugLog(config, "Creating status controller", {
    issueId,
    preferredParentCommentId,
    fallbackParentCommentId,
    parentCandidates
  });
  let statusComment = null;
  let usedParentCommentId = parentCandidates[0] || "";
  try {
    const created = await createThreadReplyWithParentFallback(
      config,
      issueId,
      parentCandidates,
      formatThinkingBody(issue?.identifier, "Analyzing request")
    );
    statusComment = created.created;
    usedParentCommentId = created.parentId;
    debugLog(config, "Status comment created", {
      issueId,
      statusCommentId: statusComment?.id || "",
      usedParentCommentId
    });
  } catch (error) {
    debugLog(config, "Status comment creation failed; using best-effort finalize-only path", {
      issueId,
      usedParentCommentId,
      error: error?.message || String(error)
    });
    return {
      isEnabled: false,
      commentId: "",
      parentCommentId: usedParentCommentId,
      update: async () => {},
      finalize: async (body) => {
        await createThreadReplyWithParentFallback(config, issueId, parentCandidates, body);
      }
    };
  }

  let lastUpdateAt = 0;
  return {
    isEnabled: Boolean(statusComment?.id),
    commentId: statusComment?.id || "",
    parentCommentId: usedParentCommentId,
    update: async (message, options = {}) => {
      if (!statusComment?.id) {
        return;
      }

      const force = Boolean(options.force);
      const now = Date.now();
      if (!force && now - lastUpdateAt < config.commentUpdateMinIntervalMs) {
        return;
      }

      lastUpdateAt = now;
      const streamPreview = options.preview
        ? truncate(sanitizeStreamingPreview(options.preview), config.maxStreamingPreviewChars)
        : "";

      try {
        await updateThreadReply(
          config,
          statusComment.id,
          formatThinkingBody(issue?.identifier, compact(message) || "Processing", streamPreview)
        );
      } catch {
        // Ignore transient status update failures and continue processing.
      }
    },
    finalize: async (body) => {
      if (!statusComment?.id) {
        await createThreadReplyWithParentFallback(config, issueId, parentCandidates, body);
        return;
      }

      try {
        await updateThreadReply(config, statusComment.id, body);
      } catch {
        debugLog(config, "Status comment update failed; creating new threaded reply", {
          issueId,
          statusCommentId: statusComment.id
        });
        await createThreadReplyWithParentFallback(config, issueId, parentCandidates, body);
      }
    }
  };
}

async function createSubissuesFromDefinitions(config, issue, definitions) {
  const createdIssues = [];

  for (const definition of definitions) {
    const teamId = resolveTeamIdForSubissue(config, definition.teamHint, issue.team?.id);
    const assigneeId = resolveAssigneeIdForSubissue(config, definition.assigneeHint);
    const description = [
      definition.description,
      "",
      `Parent issue: ${issue.identifier} (${issue.url})`
    ]
      .filter(Boolean)
      .join("\n");

    if (config.dryRun) {
      createdIssues.push({
        title: definition.title,
        teamId,
        assigneeId
      });
      continue;
    }

    const created = await createIssue(config, {
      teamId,
      projectId: issue.project?.id || undefined,
      parentId: issue.id,
      title: definition.title,
      description,
      assigneeId: assigneeId || undefined
    });
    createdIssues.push(created);
  }

  return createdIssues;
}

async function resolveSelectedIds(
  config,
  initialIds,
  fallbackCommentIds,
  idPattern = /^[OS]\d+$/i
) {
  if (initialIds.length > 0) {
    return initialIds;
  }

  const idsToRead = ensureArray(fallbackCommentIds).map((value) => compact(value)).filter(Boolean);
  if (idsToRead.length === 0) {
    return [];
  }

  const seen = new Set();
  const resolved = [];
  for (const commentId of idsToRead) {
    try {
      const comment = await fetchComment(config, commentId);
      const foundIds = extractCheckedIdsFromCommentBody(comment.body, idPattern);
      for (const foundId of foundIds) {
        if (seen.has(foundId)) {
          continue;
        }
        seen.add(foundId);
        resolved.push(foundId);
      }
    } catch {
      // Ignore comment fetch failures for selection extraction.
    }
  }

  return resolved;
}

function selectOpinionOptions(pendingOpinion, selectedIds) {
  const byId = new Map((pendingOpinion?.options || []).map((item) => [item.id.toUpperCase(), item]));
  const warnings = [];
  const selectedOptions = [];
  const seenFinding = new Set();

  for (const optionId of selectedIds) {
    const option = byId.get(optionId);
    if (!option) {
      warnings.push(`Ignoring unknown decision id ${optionId}.`);
      continue;
    }

    if (seenFinding.has(option.findingId)) {
      warnings.push(`Multiple decisions selected for ${option.findingId}; using the first selected option.`);
      continue;
    }

    seenFinding.add(option.findingId);
    selectedOptions.push(option);
  }

  return { selectedOptions, warnings };
}

function selectSplitItems(pendingSplit, selectedIds) {
  const byId = new Map((pendingSplit?.items || []).map((item) => [item.id.toUpperCase(), item]));
  const warnings = [];
  const selectedItems = [];

  for (const optionId of selectedIds) {
    const item = byId.get(optionId);
    if (!item) {
      warnings.push(`Ignoring unknown sub-issue id ${optionId}.`);
      continue;
    }
    selectedItems.push(item);
  }

  return { selectedItems, warnings };
}

async function handleOpinionCommand(config, issue, command, parentCommentId, status) {
  await status.update("Reviewing issue and generating decision options", { force: true });

  const previous = getPending(issue.id, "opinion");
  const report = await generateOpinionReport(
    config,
    issue,
    command.content,
    previous
      ? {
          summary: previous.summary,
          findings: previous.findings
        }
      : null,
    buildAiRuntime(status, "Opinion generation")
  );

  const counter = getDecisionCounter(issue.id);
  const pendingOpinion = normalizeOpinionPending(report, status.commentId || parentCommentId, {
    startFindingNumber: counter.nextFindingNumber,
    startOptionNumber: counter.nextOptionNumber
  });
  savePending(issue.id, "opinion", pendingOpinion);
  saveDecisionCounter(issue.id, pendingOpinion.nextFindingNumber, pendingOpinion.nextOptionNumber);
  return formatDecisionReviewReply(
    issue,
    pendingOpinion,
    config.agentHandle,
    config.decisionCommentMode
  );
}

async function handleSplitCommand(config, issue, command, parentCommentId, status) {
  await status.update("Generating sub-issue proposal", { force: true });

  const plan = await generateSubissuePlan(
    config,
    issue,
    command.content,
    config.maxSubissuesPerRequest,
    buildAiRuntime(status, "Sub-issue plan generation")
  );
  const proposalItems = plan.subissues.map((item, index) => ({
    id: `S${index + 1}`,
    title: item.title,
    description: item.description,
    teamHint: item.teamHint,
    assigneeHint: item.assigneeHint
  }));

  savePending(issue.id, "split", {
    sourceCommentId: status.commentId || parentCommentId,
    sourceCommentIds: [status.commentId || parentCommentId].filter(Boolean),
    items: proposalItems
  });

  return formatSubissueProposalReply(issue, plan, proposalItems, config.agentHandle);
}

async function buildSplitApplyPlan(config, issue, selectedIds) {
  const pendingSplit = getPending(issue.id, "split");
  if (!pendingSplit?.items?.length) {
    return {
      error: [
        "### No Pending Sub-Issue Proposal",
        "",
        "Run `/split` first to generate a proposal checklist."
      ].join("\n")
    };
  }

  const { selectedItems, warnings } = selectSplitItems(pendingSplit, selectedIds);
  if (selectedItems.length === 0) {
    return {
      error: [
        "### No Valid Sub-Issue Selections",
        "",
        "No valid split options were selected. Check boxes in the latest sub-issue proposal or pass IDs (for example `/apply S1 S2`)."
      ].join("\n")
    };
  }

  return {
    plan: {
      type: "split",
      selectedItems,
      warnings
    }
  };
}

async function buildOpinionApplyPlan(config, issue, selectedIds, command, status) {
  const pendingOpinion = getPending(issue.id, "opinion");
  if (!pendingOpinion?.options?.length) {
    return {
      error: [
        "### No Pending Decision List",
        "",
        "Ask for an opinion first (for example `@issue-bot give an opinion on this issue`)."
      ].join("\n")
    };
  }

  const { selectedOptions, warnings } = selectOpinionOptions(pendingOpinion, selectedIds);
  if (selectedOptions.length === 0) {
    return {
      error: [
        "### No Valid Decision Selections",
        "",
        "No valid decision options were selected. Check boxes in the latest decision list or pass IDs (for example `/apply O1 O3`)."
      ].join("\n")
    };
  }

  const selectedFindingIds = new Set(selectedOptions.map((item) => item.findingId));
  const unresolvedFindings = (pendingOpinion.findings || []).filter(
    (finding) => !selectedFindingIds.has(finding.id)
  );
  if (unresolvedFindings.length > 0) {
    const unresolvedPending = {
      ...pendingOpinion,
      summary: "Some previously raised conflicts are still unresolved. Choose one option per remaining decision before execution.",
      findings: unresolvedFindings,
      options: unresolvedFindings.flatMap((finding) => finding.options || [])
    };

    return {
      remainingPending: unresolvedPending
    };
  }

  const editSelections = selectedOptions.filter((item) => item.effect !== "CREATE_SUBISSUE");
  const subissueSelections = selectedOptions.filter((item) => item.effect === "CREATE_SUBISSUE");

  const updateSelections = editSelections.length > 0 ? editSelections : selectedOptions;
  let proposedIssueUpdate = null;
  if (updateSelections.length > 0) {
    await status.update("Preparing parent issue update plan", { force: true });
    proposedIssueUpdate = await generateIssueUpdateFromOptionSelections(
      config,
      issue,
      updateSelections,
      command.content,
      buildAiRuntime(status, "Issue update planning"),
      {
        executionPhase: "apply_plan",
        qualityGoal: "Create a structured, implementation-ready parent issue draft."
      }
    );
  }

  let subissueDefinitions = [];
  if (subissueSelections.length > 0) {
    await status.update("Preparing sub-issue plan from selected decisions", { force: true });
    const generated = await generateSubissuesFromReviewSelections(
      config,
      issue,
      subissueSelections,
      config.maxSubissuesPerRequest,
      buildAiRuntime(status, "Sub-issue planning")
    );

    subissueDefinitions = generated.subissues;
    if (subissueDefinitions.length === 0) {
      subissueDefinitions = subissueSelections
        .map((option) => ({
          title: option.subissueTitle,
          description: option.subissueDescription,
          teamHint: option.teamHint,
          assigneeHint: option.assigneeHint
        }))
        .filter((item) => item.title && item.description);
    }

    if (subissueDefinitions.length === 0) {
      warnings.push("No sub-issue definitions could be generated from selected options.");
    }
  }

  await status.update("Checking for remaining conflicts before execution", { force: true });
  const acceptedDecisionLines = selectedOptions
    .map((option) => `- ${option.id}: ${option.title} :: ${option.description}`)
    .join("\n");
  const plannedMutationLines = [
    proposedIssueUpdate
      ? `Parent issue update summary: ${proposedIssueUpdate.changeSummary || "title/description update planned"}`
      : "No parent issue update planned.",
    subissueDefinitions.length > 0
      ? `Planned sub-issues: ${subissueDefinitions.map((item) => item.title).join(", ")}`
      : "No sub-issues planned."
  ].join("\n");

  const preflightPrompt = [
    "Validate whether any conflicts or uncertainties remain before execution.",
    "Focus only on unresolved or newly introduced issues after applying the accepted decisions and planned mutations below.",
    "Do not repeat already resolved decisions unless they introduce a new contradiction.",
    "",
    "Accepted decisions:",
    acceptedDecisionLines || "- none",
    "",
    "Planned mutations:",
    plannedMutationLines
  ].join("\n");

  const preflightReport = await generateOpinionReport(
    config,
    issue,
    preflightPrompt,
    {
      summary: pendingOpinion.summary,
      findings: pendingOpinion.findings
    },
    buildAiRuntime(status, "Preflight conflict review")
  );

  const counter = getDecisionCounter(issue.id);
  const preflightPending = normalizeOpinionPending(
    preflightReport,
    pendingOpinion.sourceCommentId || "",
    {
      allowEmpty: true,
      startFindingNumber: counter.nextFindingNumber,
      startOptionNumber: counter.nextOptionNumber
    }
  );
  const normalizedPreflightPending = dedupeOpinionPending(preflightPending, {
    resolvedFindings: pendingOpinion.findings,
    resolvedOptions: selectedOptions
  });
  if (normalizedPreflightPending.options.length > 0) {
    saveDecisionCounter(
      issue.id,
      normalizedPreflightPending.nextFindingNumber,
      normalizedPreflightPending.nextOptionNumber
    );
    normalizedPreflightPending.summary = normalizedPreflightPending.summary ||
      "Additional conflicts or uncertainties remain. Resolve them before execution.";
    return {
      remainingPending: normalizedPreflightPending
    };
  }

  return {
    plan: {
      type: "opinion",
      selectedOptions,
      selectedDecisionIds: selectedOptions.map((item) => item.id),
      proposedIssueUpdate,
      subissueDefinitions,
      warnings,
      userContext: command.content
    }
  };
}

async function resolveApplySelectionsFromCommand(config, issue, command) {
  const inlineOrCheckedIds = normalizeSelectionIds(command.checkedSelections, command.inlineSelectionIds);
  if (inlineOrCheckedIds.length > 0) {
    return { selectedIds: inlineOrCheckedIds };
  }

  const pendingOpinion = getPending(issue.id, "opinion");
  const pendingSplit = getPending(issue.id, "split");

  const opinionSourceIds = pendingOpinion ? getOpinionSourceIds(pendingOpinion) : [];
  const splitSourceIds = pendingSplit
    ? [
        ...(pendingSplit.sourceCommentIds || []),
        pendingSplit.sourceCommentId || ""
      ].filter(Boolean)
    : [];

  const opinionIds = opinionSourceIds.length > 0
    ? await resolveSelectedIds(config, [], opinionSourceIds, /^O\d+$/i)
    : [];
  const splitIds = splitSourceIds.length > 0
    ? await resolveSelectedIds(config, [], splitSourceIds, /^S\d+$/i)
    : [];

  if (opinionIds.length > 0 && splitIds.length > 0) {
    return {
      error: [
        "### Ambiguous Checked Selections",
        "",
        "Checked selections were found in both decision and split lists. Use explicit IDs (for example `/apply O1 O2` or `/apply S1 S2`)."
      ].join("\n")
    };
  }

  if (opinionIds.length > 0) {
    return { selectedIds: opinionIds };
  }

  if (splitIds.length > 0) {
    return { selectedIds: splitIds };
  }

  return {
    error: [
      "### No Selections Found",
      "",
      "No checked items were found. Check options in the latest bot comment, or pass IDs directly (for example `/apply O1 O2`)."
    ].join("\n")
  };
}

async function handleApplyCommand(config, issue, command, status) {
  const selectionResult = await resolveApplySelectionsFromCommand(config, issue, command);
  if (selectionResult.error) {
    clearPending(issue.id, "applyPlan");
    return selectionResult.error;
  }

  const selectedIds = selectionResult.selectedIds || [];
  const hasSplitIds = selectedIds.some((id) => /^S\d+$/i.test(id));
  const hasOpinionIds = selectedIds.some((id) => /^O\d+$/i.test(id));

  if (hasSplitIds && hasOpinionIds) {
    clearPending(issue.id, "applyPlan");
    return [
      "### Mixed Selection Types",
      "",
      "Use one `/apply` request for split selections and another for opinion decision selections."
    ].join("\n");
  }

  let planResult = null;
  if (hasSplitIds) {
    planResult = await buildSplitApplyPlan(config, issue, selectedIds);
  } else if (hasOpinionIds) {
    planResult = await buildOpinionApplyPlan(config, issue, selectedIds, command, status);
  } else {
    clearPending(issue.id, "applyPlan");
    return [
      "### Unrecognized Selection IDs",
      "",
      "Selection IDs must look like `O1` or `S1`."
    ].join("\n");
  }

  if (planResult.error) {
    clearPending(issue.id, "applyPlan");
    return planResult.error;
  }

  if (planResult.remainingPending) {
    clearPending(issue.id, "applyPlan");
    const refreshedPending = {
      ...planResult.remainingPending,
      sourceCommentId: status.commentId || planResult.remainingPending.sourceCommentId || "",
      sourceCommentIds: [status.commentId || planResult.remainingPending.sourceCommentId || ""].filter(Boolean)
    };
    savePending(issue.id, "opinion", refreshedPending);
    return formatDecisionReviewReply(
      issue,
      refreshedPending,
      config.agentHandle,
      config.decisionCommentMode,
      {
        title: `More Decisions Needed for ${issue.identifier}`,
        intro: refreshedPending.summary
      }
    );
  }

  const applyPlan = {
    ...planResult.plan,
    sourceCommentId: status.commentId || "",
    originIssueId: issue.id
  };

  savePending(issue.id, "applyPlan", applyPlan);
  return formatApplyPlanReply(issue, applyPlan, config.agentHandle);
}

async function handleGoCommand(config, issue, status) {
  const applyPlan = getPending(issue.id, "applyPlan");
  if (!applyPlan) {
    return [
      "### No Pending Execution Plan",
      "",
      "Run `/apply` first to preview a plan, then use `/go` to execute it."
    ].join("\n");
  }

  if (applyPlan.executedAt) {
    return [
      "### Plan Already Executed",
      "",
      "This plan has already been executed. Run `/apply` again to create a new execution plan."
    ].join("\n");
  }

  if (applyPlan.type === "split") {
    await status.update("Executing approved split plan", { force: true });
    const createdIssues = await createSubissuesFromDefinitions(config, issue, applyPlan.selectedItems || []);
    savePending(issue.id, "applyPlan", {
      ...applyPlan,
      executedAt: Date.now()
    });
    return formatSplitApplyReply(
      issue,
      applyPlan.selectedItems || [],
      createdIssues,
      config.dryRun,
      applyPlan.warnings || []
    );
  }

  if (applyPlan.type !== "opinion") {
    return [
      "### Unsupported Plan Type",
      "",
      "The pending plan has an unknown type and cannot be executed."
    ].join("\n");
  }

  let updateOutcome = null;
  const selectedOptions = ensureArray(applyPlan.selectedOptions);
  let finalIssueUpdate = applyPlan.proposedIssueUpdate || null;
  if (selectedOptions.length > 0) {
    await status.update("Finalizing structured parent issue update", { force: true });
    finalIssueUpdate = await generateIssueUpdateFromOptionSelections(
      config,
      issue,
      selectedOptions,
      applyPlan.userContext || "",
      buildAiRuntime(status, "Go issue finalization"),
      {
        executionPhase: "go_execute",
        qualityGoal: "Produce a complete, structured, implementation-ready issue definition."
      }
    );
  }

  if (finalIssueUpdate) {
    await status.update("Executing planned parent issue update", { force: true });
    if (config.dryRun) {
      updateOutcome = {
        issue: {
          identifier: issue.identifier,
          url: issue.url,
          title: finalIssueUpdate.title
        },
        changeSummary: finalIssueUpdate.changeSummary
      };
    } else {
      const updated = await updateIssue(config, issue.id, {
        title: finalIssueUpdate.title,
        description: finalIssueUpdate.description
      });
      updateOutcome = {
        issue: updated,
        changeSummary: finalIssueUpdate.changeSummary
      };
    }
  }

  let createdIssues = [];
  if ((applyPlan.subissueDefinitions || []).length > 0) {
    await status.update("Executing planned sub-issue creation", { force: true });
    createdIssues = await createSubissuesFromDefinitions(config, issue, applyPlan.subissueDefinitions);
  }

  savePending(issue.id, "applyPlan", {
    ...applyPlan,
    executedAt: Date.now(),
    executedIssueUpdate: finalIssueUpdate
  });

  return formatOpinionApplyReply(
    issue,
    selectedOptions,
    updateOutcome,
    createdIssues,
    config.dryRun,
    applyPlan.warnings || []
  );
}

async function handleEditIssueCommand(config, issue, command, status) {
  if (!command.editInstruction) {
    return [
      "### Missing Edit Instruction",
      "",
      "Use `/edit issue: <what to change>` so I can safely apply an explicit update."
    ].join("\n");
  }

  await status.update("Generating issue edit", { force: true });
  const proposed = await generateIssueUpdate(
    config,
    issue,
    command.editInstruction,
    buildAiRuntime(status, "Issue edit generation")
  );

  if (config.dryRun) {
    return formatIssueEditReply(
      issue,
      {
        identifier: issue.identifier,
        url: issue.url,
        title: proposed.title
      },
      proposed.changeSummary,
      true
    );
  }

  const updated = await updateIssue(config, issue.id, {
    title: proposed.title,
    description: proposed.description
  });

  return formatIssueEditReply(issue, updated, proposed.changeSummary, false);
}

function shouldIgnoreComment(config, eventData) {
  if (!eventData) {
    return true;
  }

  if (!eventData.issueId || !eventData.body || !eventData.id) {
    return true;
  }

  if (isKnownBotCommentId(eventData.id)) {
    return true;
  }

  if (config.linearBotUserId && eventData.userId === config.linearBotUserId) {
    return true;
  }

  return false;
}

export async function handleLinearEvent(config, payload) {
  if (!payload || payload.type !== "Comment" || payload.action !== "create") {
    return { ignored: true, reason: "Not a comment create event." };
  }

  const eventData = payload.data;
  debugLog(config, "Received comment event", {
    payloadType: payload.type,
    payloadAction: payload.action,
    issueId: eventData?.issueId || "",
    commentId: eventData?.id || "",
    parentId: compact(eventData?.parent?.id) || compact(eventData?.parentId) || "",
    userId: eventData?.userId || ""
  });

  if (shouldIgnoreComment(config, eventData)) {
    debugLog(config, "Ignoring comment by safety rules", {
      issueId: eventData?.issueId || "",
      commentId: eventData?.id || ""
    });
    return { ignored: true, reason: "Comment ignored by safety rules." };
  }

  let command = parseAgentCommand(eventData.body, config.agentHandle);
  if (!command) {
    const isRefinement = isLikelyRefinementComment(eventData.body) &&
      await isCommentInTrackedOpinionThread(config, eventData.issueId, eventData);
    if (!isRefinement) {
      debugLog(config, "Ignoring comment: not command/refinement", {
        issueId: eventData?.issueId || "",
        commentId: eventData?.id || ""
      });
      return { ignored: true, reason: "Comment did not target agent command surface." };
    }

    command = {
      kind: CommandKind.OPINION,
      raw: compact(eventData.body),
      content: compact(eventData.body),
      editInstruction: "",
      checkedSelections: [],
      inlineSelectionIds: []
    };
  }

  let issue = null;
  let status = null;
  const preferredParentId = getDirectReplyParentId(eventData);
  try {
    issue = await fetchIssueContext(config, eventData.issueId);
    const threadRootParentId = await resolveThreadRootParentId(config, eventData);
    const parentCandidates = buildParentCandidates(preferredParentId, threadRootParentId);
    const initialParentId = parentCandidates[0];
    debugLog(config, "Resolved thread parents", {
      issueId: eventData.issueId,
      preferredParentId,
      threadRootParentId,
      parentCandidates
    });
    if (!initialParentId) {
      throw new Error("Could not determine thread parent comment id.");
    }

    status = await createStatusController(
      config,
      issue,
      eventData.issueId,
      preferredParentId,
      threadRootParentId
    );
    const replyParentId = status.parentCommentId || initialParentId;
    const replyParentCandidates = buildParentCandidates(replyParentId, threadRootParentId);
    let replyPayload = "";

    if (command.kind === CommandKind.OPINION) {
      replyPayload = await handleOpinionCommand(config, issue, command, replyParentId, status);
    } else if (command.kind === CommandKind.SPLIT) {
      replyPayload = await handleSplitCommand(config, issue, command, replyParentId, status);
    } else if (command.kind === CommandKind.APPLY) {
      replyPayload = await handleApplyCommand(config, issue, command, status);
    } else if (command.kind === CommandKind.GO) {
      replyPayload = await handleGoCommand(config, issue, status);
    } else if (command.kind === CommandKind.EDIT_ISSUE) {
      replyPayload = await handleEditIssueCommand(config, issue, command, status);
    } else {
      replyPayload = [
        "### Unsupported Command",
        "",
        "I recognized this as a command, but couldn't map it to a supported action."
      ].join("\n");
    }

    const reply = normalizeReplyPayload(replyPayload);
    debugLog(config, "Finalizing primary reply", {
      issueId: eventData.issueId,
      action: command.kind,
      hasAdditionalBodies: reply.additionalBodies.length > 0,
      additionalCount: reply.additionalBodies.length
    });
    await status.finalize(reply.primaryBody);

    const additionalCommentIds = [];
    for (const body of reply.additionalBodies) {
      try {
        const created = await createThreadReplyWithParentFallback(
          config,
          eventData.issueId,
          replyParentCandidates,
          body
        );
        if (created?.created?.id) {
          additionalCommentIds.push(created.created.id);
        }
      } catch {
        // Best effort only for additional comments.
      }
    }

    if (additionalCommentIds.length > 0) {
      if (command.kind === CommandKind.SPLIT) {
        attachSourceCommentIds(issue.id, "split", status.commentId, additionalCommentIds);
      } else if (command.kind === CommandKind.OPINION || command.kind === CommandKind.APPLY) {
        attachSourceCommentIds(issue.id, "opinion", status.commentId, additionalCommentIds);
      }
    }

    debugLog(config, "Event handled successfully", {
      issue: issue.identifier,
      action: command.kind
    });
    return { ignored: false, action: command.kind, issue: issue.identifier };
  } catch (error) {
    debugLog(config, "Event handling failed", {
      issueId: eventData?.issueId || "",
      commentId: eventData?.id || "",
      error: error?.message || String(error)
    });
    const errorBody = formatErrorReply(issue?.identifier, error);
    if (status?.finalize) {
      try {
        await status.finalize(errorBody);
      } catch {
        // Ignore secondary reporting errors.
      }
    } else if (eventData.issueId && eventData.id) {
      const threadRootParentId = await resolveThreadRootParentId(config, eventData);
      const parentCandidates = buildParentCandidates(preferredParentId, threadRootParentId);
      try {
        await createThreadReplyWithParentFallback(config, eventData.issueId, parentCandidates, errorBody);
      } catch {
        // Ignore secondary reporting errors.
      }
    }
    return { ignored: false, action: "error", error: error?.message || String(error) };
  }
}
