export function parseBoolean(value, defaultValue = false) {
  if (value == null || value === "") {
    return defaultValue;
  }

  const normalized = String(value).trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export function clampInteger(value, fallback, min, max) {
  const numeric = Number.parseInt(String(value ?? ""), 10);
  if (Number.isNaN(numeric)) {
    return fallback;
  }

  return Math.max(min, Math.min(max, numeric));
}

export function normalizeHandle(value) {
  return String(value || "issue-bot").replace(/^@+/, "").trim().toLowerCase();
}

export function safeJsonParse(value, fallback = null) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function parseJsonMap(rawValue, variableName) {
  if (!rawValue) {
    return {};
  }

  const parsed = safeJsonParse(rawValue, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${variableName} must be a JSON object.`);
  }

  return parsed;
}

export function compact(value) {
  if (value == null) {
    return "";
  }

  return String(value).trim();
}

export function truncate(value, maxLength) {
  const text = compact(value);
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength - 1)}…`;
}

export function isLikelyId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{8,}$/.test(value.trim());
}

export function ensureArray(value) {
  if (Array.isArray(value)) {
    return value;
  }

  return [];
}
