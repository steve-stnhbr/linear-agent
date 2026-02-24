import { clampInteger, normalizeHandle, parseBoolean, parseJsonMap } from "./utils.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function loadEnvFromFile() {
  const envPath = resolve(process.cwd(), ".env");
  if (!existsSync(envPath)) {
    return;
  }

  const raw = readFileSync(envPath, "utf8");
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim().replace(/^['"]|['"]$/g, "");
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function loadConfig() {
  loadEnvFromFile();

  const decisionCommentModeRaw = String(process.env.DECISION_COMMENT_MODE || "single").trim().toLowerCase();
  const decisionCommentMode = decisionCommentModeRaw === "per_decision"
    ? "per_decision"
    : "single";

  const config = {
    port: clampInteger(process.env.PORT, 8787, 1, 65535),
    linearApiUrl: process.env.LINEAR_API_URL || "https://api.linear.app/graphql",
    linearApiKey: requireEnv("LINEAR_API_KEY"),
    linearWebhookSecret: requireEnv("LINEAR_WEBHOOK_SECRET"),
    linearBotUserId: process.env.LINEAR_BOT_USER_ID || "",
    openAiApiKey: process.env.OPENAI_API_KEY || "",
    openAiApiUrl: process.env.OPENAI_API_URL || "https://api.openai.com/v1/chat/completions",
    openAiModel: process.env.OPENAI_MODEL || "gpt-4.1-mini",
    promptsYamlPath: process.env.PROMPTS_YAML_PATH || "config/prompts.yaml",
    streamModelResponses: parseBoolean(process.env.STREAM_MODEL_RESPONSES, true),
    agentHandle: normalizeHandle(process.env.AGENT_HANDLE || "issue-bot"),
    decisionCommentMode,
    maxSubissuesPerRequest: clampInteger(process.env.MAX_SUBISSUES_PER_REQUEST, 6, 1, 20),
    commentUpdateMinIntervalMs: clampInteger(process.env.COMMENT_UPDATE_MIN_INTERVAL_MS, 1200, 200, 10000),
    maxStreamingPreviewChars: clampInteger(process.env.MAX_STREAMING_PREVIEW_CHARS, 3000, 300, 12000),
    dryRun: parseBoolean(process.env.DRY_RUN, false),
    debug: parseBoolean(process.env.DEBUG, false),
    assigneeNameToId: parseJsonMap(process.env.ASSIGNEE_NAME_TO_ID_JSON, "ASSIGNEE_NAME_TO_ID_JSON"),
    teamNameToId: parseJsonMap(process.env.TEAM_NAME_TO_ID_JSON, "TEAM_NAME_TO_ID_JSON")
  };

  return config;
}
