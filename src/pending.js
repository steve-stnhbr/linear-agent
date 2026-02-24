const MAX_PENDING_ISSUES = 500;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const pendingByIssue = new Map();

function pruneExpired() {
  const now = Date.now();
  for (const [issueId, payload] of pendingByIssue) {
    const latestCreatedAt = Object.values(payload || {}).reduce((maxValue, entry) => {
      const createdAt = entry?.createdAt || 0;
      return Math.max(maxValue, createdAt);
    }, 0);

    if (!latestCreatedAt || now - latestCreatedAt > PENDING_TTL_MS) {
      pendingByIssue.delete(issueId);
    }
  }

  while (pendingByIssue.size > MAX_PENDING_ISSUES) {
    const firstKey = pendingByIssue.keys().next().value;
    pendingByIssue.delete(firstKey);
  }
}

export function savePending(issueId, kind, value) {
  pruneExpired();
  const existing = pendingByIssue.get(issueId) || {};
  existing[kind] = {
    ...value,
    createdAt: Date.now()
  };
  pendingByIssue.set(issueId, existing);
}

export function getPending(issueId, kind) {
  pruneExpired();
  const existing = pendingByIssue.get(issueId);
  if (!existing) {
    return null;
  }

  return existing[kind] || null;
}

export function clearPending(issueId, kind) {
  pruneExpired();
  const existing = pendingByIssue.get(issueId);
  if (!existing) {
    return;
  }

  if (!(kind in existing)) {
    return;
  }

  delete existing[kind];
  if (Object.keys(existing).length === 0) {
    pendingByIssue.delete(issueId);
    return;
  }

  pendingByIssue.set(issueId, existing);
}
