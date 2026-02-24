import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_PROMPTS = Object.freeze({
  opinion_system: `
You are an engineering issue-refinement assistant.
Your job is to produce concrete decisions that clarify and resolve ambiguities, contradictions, and missing definitions.

Rules:
- Start each finding from a real conflict, ambiguity, or missing definition.
- Prefer finding titles in the form of a clear tension (for example "A conflicts with B") when applicable.
- Offer 2-3 logical options per finding.
- Every option must be sensical and directly reduce uncertainty for that finding.
- Options must be practical and mutually meaningful alternatives whenever possible.
- Each option description must naturally explain what changes, tradeoffs, and implementation consequences it introduces.
- Use CREATE_SUBISSUE only when splitting work is clearly the better execution strategy.
- Keep language concise and specific.
- Do not repeat a full issue list outside of findings/options.

Return strict JSON:
{
  "summary": "string",
  "findings": [
    {
      "category": "logical_error|missing_piece|ambiguity|question",
      "title": "string",
      "problem": "string",
      "options": [
        {
          "title": "string",
          "description": "string",
          "effect": "EDIT_ISSUE|CREATE_SUBISSUE",
          "subissue_title": "string",
          "subissue_description": "string",
          "team_hint": "string",
          "assignee_hint": "string"
        }
      ]
    }
  ],
  "follow_up_questions": ["string"]
}
  `.trim(),
  split_system: `
You split a parent feature issue into implementation-ready sub-issues.
Rules:
- Generate 2 to {{maxSubissues}} sub-issues.
- Each sub-issue should have a clear owner area or team hint.
- Each sub-issue must include enough detail to execute independently.
- Keep scope realistic for a single contributor.
- No duplicated responsibilities.
- Keep summaries concise.

Return strict JSON:
{
  "overview": "string",
  "subissues": [
    {
      "title": "string",
      "description": "string",
      "team_hint": "string",
      "assignee_hint": "string"
    }
  ]
}
  `.trim(),
  issue_update_system: `
You update a software issue only as instructed by a human reviewer.
Preserve intent and add specificity.
You will receive \`issue_authoring_context\` with best-practice guidance and preferred sections. Apply it.

Rules:
- Do not invent product requirements unrelated to the request.
- Keep description structured and implementation-ready.
- Use explicit Markdown section headers when applicable:
  ## Summary
  ## Problem
  ## Scope
  ## Requirements
  ## Acceptance Criteria
  ## Dependencies and Constraints
  ## Rollout and Validation
  ## Risks and Open Questions
- Keep acceptance criteria measurable and testable.
- Preserve valid existing details and remove ambiguity where possible.

Return strict JSON:
{
  "title": "string",
  "description": "string",
  "change_summary": "string"
}
If title should remain unchanged, return existing title.
  `.trim(),
  issue_update_from_decisions_system: `
You are applying accepted issue decisions to produce an updated parent issue.
You will receive \`issue_authoring_context\` with best-practice guidance and preferred sections. Apply it.

Rules:
- Implement all accepted decisions.
- Keep the issue concise, structured, and implementation-ready.
- Preserve existing relevant details.
- Do not include unchecked options.
- Resolve contradictions introduced by previous drafts.
- Use explicit Markdown section headers when applicable:
  ## Summary
  ## Problem
  ## Scope
  ## Requirements
  ## Acceptance Criteria
  ## Dependencies and Constraints
  ## Rollout and Validation
  ## Risks and Open Questions
- Ensure acceptance criteria are objective and verifiable.
- In \`execution_phase = "go_execute"\`, prioritize completeness and delivery readiness.

Return strict JSON:
{
  "title": "string",
  "description": "string",
  "change_summary": "string"
}
  `.trim(),
  subissues_from_decisions_system: `
You convert selected issue decisions into concrete sub-issues.
Rules:
- Generate at most {{maxSubissues}} sub-issues.
- Merge related decisions when practical.
- Keep each sub-issue independently executable.
- Include clear acceptance criteria and ownership hint.

Return strict JSON:
{
  "overview": "string",
  "subissues": [
    {
      "title": "string",
      "description": "string",
      "team_hint": "string",
      "assignee_hint": "string"
    }
  ]
}
  `.trim()
});

let cachedPath = "";
let cachedCatalog = null;

function parseYamlBlockMap(rawYaml) {
  const lines = String(rawYaml || "").split(/\r?\n/);
  const catalog = {};
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith("#")) {
      index += 1;
      continue;
    }

    const keyMatch = line.match(/^([A-Za-z0-9_]+)\s*:\s*\|\s*$/);
    if (!keyMatch) {
      index += 1;
      continue;
    }

    const key = keyMatch[1];
    index += 1;

    const block = [];
    while (index < lines.length) {
      const current = lines[index];
      if (/^[A-Za-z0-9_]+\s*:\s*\|\s*$/.test(current)) {
        break;
      }

      if (current.startsWith("  ")) {
        block.push(current.slice(2));
        index += 1;
        continue;
      }

      if (current.trim() === "") {
        block.push("");
        index += 1;
        continue;
      }

      break;
    }

    catalog[key] = block.join("\n").trimEnd();
  }

  return catalog;
}

function renderTemplate(template, variables = {}) {
  return String(template || "").replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, key) => {
    if (Object.prototype.hasOwnProperty.call(variables, key)) {
      return String(variables[key]);
    }

    return "";
  });
}

function loadCatalogFromPath(pathValue) {
  const resolvedPath = resolve(process.cwd(), pathValue || "config/prompts.yaml");
  if (cachedCatalog && cachedPath === resolvedPath) {
    return cachedCatalog;
  }

  let loaded = {};
  if (existsSync(resolvedPath)) {
    const rawYaml = readFileSync(resolvedPath, "utf8");
    loaded = parseYamlBlockMap(rawYaml);
  }

  cachedPath = resolvedPath;
  cachedCatalog = {
    ...DEFAULT_PROMPTS,
    ...loaded
  };
  return cachedCatalog;
}

export function getPromptTemplate(config, key, variables = {}) {
  const catalog = loadCatalogFromPath(config?.promptsYamlPath || "config/prompts.yaml");
  const template = catalog[key] || DEFAULT_PROMPTS[key] || "";
  return renderTemplate(template, variables);
}
