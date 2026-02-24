import { compact, ensureArray, truncate } from "./utils.js";
import { getPromptTemplate } from "./prompts.js";

const ISSUE_BEST_PRACTICES = Object.freeze([
  "State the user or business problem and target outcome in plain language.",
  "Define scope boundaries explicitly; include non-goals when helpful.",
  "List concrete functional requirements and key edge cases.",
  "Include measurable acceptance criteria that can be tested objectively.",
  "Call out dependencies, assumptions, and relevant constraints.",
  "Describe rollout and validation expectations when rollout risk exists.",
  "Keep content implementation-ready and remove unresolved ambiguity when possible."
]);

const ISSUE_PREFERRED_SECTIONS = Object.freeze([
  "Summary",
  "Problem",
  "Scope",
  "Requirements",
  "Acceptance Criteria",
  "Dependencies and Constraints",
  "Rollout and Validation",
  "Risks and Open Questions"
]);

function buildIssueAuthoringContext() {
  return {
    best_practices: ISSUE_BEST_PRACTICES,
    preferred_sections: ISSUE_PREFERRED_SECTIONS
  };
}

function extractTextContent(messageContent) {
  if (!messageContent) {
    return "";
  }

  if (typeof messageContent === "string") {
    return messageContent;
  }

  if (Array.isArray(messageContent)) {
    return messageContent
      .map((item) => {
        if (typeof item === "string") {
          return item;
        }

        return item?.text || "";
      })
      .join("\n");
  }

  return "";
}

function parseJsonFromModelText(text) {
  const trimmed = compact(text);
  if (!trimmed) {
    throw new Error("Model returned an empty response.");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Continue to fenced/extracted parsing.
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Continue to brace extraction.
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
  }

  throw new Error("Failed to parse model output as JSON.");
}

function extractStreamDelta(parsedLine) {
  const choice = parsedLine?.choices?.[0];
  if (!choice) {
    return "";
  }

  const delta = choice.delta?.content;
  if (typeof delta === "string") {
    return delta;
  }

  if (Array.isArray(delta)) {
    return delta
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        return part?.text || "";
      })
      .join("");
  }

  return "";
}

async function streamChatCompletionText(response, onStreamText) {
  const reader = response.body?.getReader();
  if (!reader) {
    return "";
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let accumulated = "";
  let streamEnded = false;

  while (!streamEnded) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });

    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) {
        break;
      }

      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);

      if (!line || !line.startsWith("data:")) {
        continue;
      }

      const payload = line.slice(5).trim();
      if (!payload) {
        continue;
      }

      if (payload === "[DONE]") {
        streamEnded = true;
        break;
      }

      let parsedLine = null;
      try {
        parsedLine = JSON.parse(payload);
      } catch {
        continue;
      }

      const token = extractStreamDelta(parsedLine);
      if (!token) {
        continue;
      }

      accumulated += token;
      if (onStreamText) {
        await onStreamText(accumulated, false);
      }
    }
  }

  if (onStreamText) {
    await onStreamText(accumulated, true);
  }

  return accumulated;
}

async function callOpenAiJson(config, systemPrompt, userPrompt, runtime = null) {
  if (!config.openAiApiKey) {
    throw new Error("OPENAI_API_KEY is not set.");
  }

  const shouldStream = Boolean(config.streamModelResponses && runtime?.onStreamText);
  const requestBody = {
    model: config.openAiModel,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ]
  };

  if (shouldStream) {
    requestBody.stream = true;
  }

  const response = await fetch(config.openAiApiUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.openAiApiKey}`
    },
    body: JSON.stringify(requestBody)
  });

  if (!response.ok) {
    const bodyText = await response.text();
    throw new Error(`OpenAI request failed (${response.status}): ${bodyText}`);
  }

  if (shouldStream) {
    const streamedText = await streamChatCompletionText(response, runtime.onStreamText);
    return parseJsonFromModelText(streamedText);
  }

  const body = await response.json();
  const text = extractTextContent(body?.choices?.[0]?.message?.content);
  return parseJsonFromModelText(text);
}

function buildIssueContext(issue) {
  return {
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description || "",
    url: issue.url,
    team: issue.team?.name || "",
    state: issue.state?.name || "",
    project: issue.project?.name || "",
    assignee: issue.assignee?.name || "",
    labels: ensureArray(issue.labels?.nodes).map((label) => label.name)
  };
}

function normalizeEffect(effect) {
  const normalized = compact(effect).toUpperCase();
  if (normalized === "CREATE_SUBISSUE") {
    return "CREATE_SUBISSUE";
  }
  return "EDIT_ISSUE";
}

export async function generateOpinionReport(config, issue, userPrompt, priorReview = null, runtime = null) {
  const systemPrompt = getPromptTemplate(config, "opinion_system");
  const prompt = JSON.stringify(
    {
      user_request: truncate(userPrompt, 2000),
      issue: buildIssueContext(issue),
      previous_review: priorReview
        ? {
            summary: priorReview.summary || "",
            findings: ensureArray(priorReview.findings).slice(0, 30)
          }
        : null
    },
    null,
    2
  );

  const parsed = await callOpenAiJson(config, systemPrompt, prompt, runtime);
  return {
    summary: compact(parsed.summary),
    findings: ensureArray(parsed.findings)
      .map((finding) => ({
        category: compact(finding?.category) || "ambiguity",
        title: compact(finding?.title),
        problem: compact(finding?.problem),
        options: ensureArray(finding?.options)
          .map((option) => ({
            title: compact(option?.title || option?.label),
            description: compact(option?.description || option?.entails),
            effect: normalizeEffect(option?.effect),
            subissueTitle: compact(option?.subissue_title),
            subissueDescription: compact(option?.subissue_description),
            teamHint: compact(option?.team_hint),
            assigneeHint: compact(option?.assignee_hint)
          }))
          .filter((option) => option.title && option.description)
      }))
      .filter((finding) => (finding.title || finding.problem) && finding.options.length > 0),
    followUpQuestions: ensureArray(parsed.follow_up_questions).map((value) => compact(value)).filter(Boolean)
  };
}

export async function generateSubissuePlan(config, issue, userPrompt, maxSubissues, runtime = null) {
  const systemPrompt = getPromptTemplate(config, "split_system", {
    maxSubissues
  });
  const prompt = JSON.stringify(
    {
      user_request: truncate(userPrompt, 2000),
      issue: buildIssueContext(issue)
    },
    null,
    2
  );

  const parsed = await callOpenAiJson(config, systemPrompt, prompt, runtime);
  return {
    overview: compact(parsed.overview),
    subissues: ensureArray(parsed.subissues)
      .slice(0, maxSubissues)
      .map((item) => ({
        title: compact(item?.title),
        description: compact(item?.description),
        teamHint: compact(item?.team_hint),
        assigneeHint: compact(item?.assignee_hint)
      }))
      .filter((item) => item.title && item.description)
  };
}

export async function generateIssueUpdate(config, issue, instruction, runtime = null) {
  const systemPrompt = getPromptTemplate(config, "issue_update_system");
  const prompt = JSON.stringify(
    {
      edit_instruction: truncate(instruction, 2000),
      issue: buildIssueContext(issue),
      issue_authoring_context: buildIssueAuthoringContext()
    },
    null,
    2
  );

  const parsed = await callOpenAiJson(config, systemPrompt, prompt, runtime);
  return {
    title: compact(parsed.title) || issue.title,
    description: compact(parsed.description) || issue.description || "",
    changeSummary: compact(parsed.change_summary)
  };
}

export async function generateIssueUpdateFromOptionSelections(
  config,
  issue,
  selectedOptions,
  userContext = "",
  runtime = null,
  options = {}
) {
  const systemPrompt = getPromptTemplate(config, "issue_update_from_decisions_system");
  const executionPhase = compact(options.executionPhase) || "planning";
  const qualityGoal = compact(options.qualityGoal);
  const prompt = JSON.stringify(
    {
      user_context: truncate(userContext, 2000),
      execution_phase: executionPhase,
      quality_goal: qualityGoal,
      issue: buildIssueContext(issue),
      accepted_decisions: ensureArray(selectedOptions).map((option) => ({
        id: option.id,
        title: option.title,
        description: option.description
      })),
      issue_authoring_context: buildIssueAuthoringContext()
    },
    null,
    2
  );

  const parsed = await callOpenAiJson(config, systemPrompt, prompt, runtime);
  return {
    title: compact(parsed.title) || issue.title,
    description: compact(parsed.description) || issue.description || "",
    changeSummary: compact(parsed.change_summary)
  };
}

export async function generateSubissuesFromReviewSelections(
  config,
  issue,
  selectedOptions,
  maxSubissues,
  runtime = null
) {
  const systemPrompt = getPromptTemplate(config, "subissues_from_decisions_system", {
    maxSubissues
  });
  const prompt = JSON.stringify(
    {
      issue: buildIssueContext(issue),
      selected_decisions: ensureArray(selectedOptions).map((option) => ({
        id: option.id,
        finding: option.problem || "",
        title: option.title,
        description: option.description,
        subissue_title_hint: option.subissueTitle || "",
        subissue_description_hint: option.subissueDescription || "",
        team_hint: option.teamHint || "",
        assignee_hint: option.assigneeHint || ""
      }))
    },
    null,
    2
  );

  const parsed = await callOpenAiJson(config, systemPrompt, prompt, runtime);
  return {
    overview: compact(parsed.overview),
    subissues: ensureArray(parsed.subissues)
      .slice(0, maxSubissues)
      .map((item) => ({
        title: compact(item?.title),
        description: compact(item?.description),
        teamHint: compact(item?.team_hint),
        assigneeHint: compact(item?.assignee_hint)
      }))
      .filter((item) => item.title && item.description)
  };
}
