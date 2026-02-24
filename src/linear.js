import { compact } from "./utils.js";

function debugLog(config, message, metadata = null) {
  if (!config?.debug) {
    return;
  }

  if (metadata && typeof metadata === "object") {
    console.log(`[linear][debug] ${message}`, metadata);
    return;
  }

  console.log(`[linear][debug] ${message}`);
}

function extractOperationName(query) {
  const text = String(query || "");
  const match = text.match(/\b(query|mutation)\s+([A-Za-z0-9_]+)/);
  if (!match?.[2]) {
    return "UnknownOperation";
  }

  return match[2];
}

function formatGraphQlErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) {
    return "Unknown GraphQL error.";
  }

  return errors
    .map((err) => {
      const message = err?.message || "Unknown error";
      const path = Array.isArray(err?.path) ? ` path=${err.path.join(".")}` : "";
      const code = err?.extensions?.code ? ` code=${err.extensions.code}` : "";
      const validation = err?.extensions?.validation
        ? ` validation=${JSON.stringify(err.extensions.validation)}`
        : "";
      return `${message}${path}${code}${validation}`;
    })
    .join(" | ");
}

export async function linearRequest(config, query, variables = {}) {
  const operationName = extractOperationName(query);
  debugLog(config, "Sending request", {
    operationName,
    variableKeys: Object.keys(variables || {})
  });

  const response = await fetch(config.linearApiUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: config.linearApiKey
    },
    body: JSON.stringify({ query, variables })
  });

  if (!response.ok) {
    const bodyText = await response.text();
    debugLog(config, "HTTP error from Linear API", {
      operationName,
      status: response.status,
      bodyText: bodyText.slice(0, 1200)
    });
    throw new Error(`Linear API request failed (${response.status}): ${bodyText}`);
  }

  const body = await response.json();
  if (body.errors?.length) {
    debugLog(config, "GraphQL errors from Linear API", {
      operationName,
      errors: body.errors
    });
    throw new Error(formatGraphQlErrors(body.errors));
  }

  debugLog(config, "Linear request succeeded", {
    operationName
  });
  return body.data;
}

export async function fetchIssueContext(config, issueId) {
  const query = `
    query IssueContext($issueId: String!) {
      issue(id: $issueId) {
        id
        identifier
        title
        description
        url
        team {
          id
          name
        }
        state {
          id
          name
          type
        }
        project {
          id
          name
        }
        assignee {
          id
          name
        }
        parent {
          id
          identifier
          title
        }
        labels {
          nodes {
            id
            name
          }
        }
      }
    }
  `;

  const data = await linearRequest(config, query, { issueId });
  if (!data.issue) {
    throw new Error(`Issue not found for id ${issueId}`);
  }

  return data.issue;
}

export async function createComment(config, input) {
  const query = `
    mutation CommentCreate($input: CommentCreateInput!) {
      commentCreate(input: $input) {
        success
        comment {
          id
          url
        }
      }
    }
  `;

  const data = await linearRequest(config, query, { input });
  if (!data.commentCreate?.success) {
    throw new Error("Linear commentCreate returned success=false.");
  }

  return data.commentCreate.comment;
}

export async function fetchComment(config, commentId) {
  const query = `
    query CommentById($commentId: String!) {
      comment(id: $commentId) {
        id
        body
        parent {
          id
        }
      }
    }
  `;

  const data = await linearRequest(config, query, { commentId });
  if (!data.comment) {
    throw new Error(`Comment not found for id ${commentId}`);
  }

  return data.comment;
}

export async function updateComment(config, commentId, input) {
  const query = `
    mutation CommentUpdate($commentId: String!, $input: CommentUpdateInput!) {
      commentUpdate(id: $commentId, input: $input) {
        success
        comment {
          id
          url
        }
      }
    }
  `;

  const data = await linearRequest(config, query, { commentId, input });
  if (!data.commentUpdate?.success) {
    throw new Error("Linear commentUpdate returned success=false.");
  }

  return data.commentUpdate.comment;
}

export async function createIssue(config, input) {
  const query = `
    mutation IssueCreate($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue {
          id
          identifier
          title
          url
        }
      }
    }
  `;

  const data = await linearRequest(config, query, { input });
  if (!data.issueCreate?.success) {
    throw new Error("Linear issueCreate returned success=false.");
  }

  return data.issueCreate.issue;
}

export async function updateIssue(config, issueId, input) {
  const query = `
    mutation IssueUpdate($issueId: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $issueId, input: $input) {
        success
        issue {
          id
          identifier
          title
          url
        }
      }
    }
  `;

  const data = await linearRequest(config, query, { issueId, input });
  if (!data.issueUpdate?.success) {
    throw new Error("Linear issueUpdate returned success=false.");
  }

  return data.issueUpdate.issue;
}

export function buildThreadReplyInput(issueId, parentCommentId, body) {
  const input = {
    body: compact(body)
  };

  if (parentCommentId) {
    input.parentId = parentCommentId;
    return input;
  }

  input.issueId = issueId;
  return input;
}
