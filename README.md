# Linear Issue Opinion Agent

A lightweight Linear webhook agent that:

- responds in-thread when asked for an opinion on an issue
- posts an immediate `Thinking...` reply and updates that same comment until complete
- returns a concise summary and a grouped decision checklist (`issue -> options`)
- creates sub-issues and issue edits in a gated two-step flow (`/apply` plan, then `/go` execute)
- can resolve follow-on conflicts by generating a new decision review after execution

## What it does

The agent listens for `Comment` `create` webhook events and acts when a comment targets the configured handle (for example `@issue-bot`), uses a supported slash command, or provides plain-text refinement in an active decision thread.

Supported command intents:

- `opinion` (default when addressed): reviews issue quality and returns resolution decision options as checkboxes
- `split`: generates sub-issue proposals with checkboxes (does not create yet)
- `apply`: builds and shows an execution plan from selected options (from checked boxes or explicit IDs, no mutations yet)
- `go`: executes the latest plan created by `/apply`
- `edit issue`: updates title/description only when explicitly requested

`/go` is only executable when `/apply` finds no remaining unresolved decision points.
For opinion plans, `/go` also regenerates the parent issue into a best-practice, structured implementation-ready format before applying the update.

All replies are posted as threaded replies to the triggering comment (`parentId`), so feedback stays in context.
The agent first posts a temporary status comment and then replaces it with the final response.

## Safety constraints

- ignores comments that do not address the agent
- ignores comments created by the bot user if `LINEAR_BOT_USER_ID` is configured
- rejects webhook calls with invalid signatures
- de-duplicates webhook deliveries using `Linear-Delivery`
- never updates an issue unless explicitly asked via `/go` (after `/apply`) or `/edit issue`

## Setup

1. Create env file:

```bash
cp .env.example .env
```

2. Fill required values:

- `LINEAR_API_KEY`
- `LINEAR_WEBHOOK_SECRET`
- `OPENAI_API_KEY`

3. Run tests:

```bash
npm test
```

4. Start server:

```bash
npm start
```

5. In Linear, create a webhook pointing to:

- `POST /linear/webhook`

Also set `LINEAR_WEBHOOK_SECRET` to the same secret configured in Linear.

## Install in your Linear workspace

This project runs as a self-hosted internal integration. Quick path:

1. Deploy this service to a public HTTPS endpoint (for example Render, Railway, Fly.io, or your own infra).
2. In Linear, create a bot/service account (recommended) and generate an API key for it.
3. Set env vars in your deploy target:
- `LINEAR_API_KEY` = bot/service API key
- `LINEAR_WEBHOOK_SECRET` = random secret
- `LINEAR_BOT_USER_ID` = bot user ID from Linear (recommended)
- `OPENAI_API_KEY` = model key
4. In Linear: `Settings -> API -> Webhooks -> New webhook`
- URL: `https://<your-domain>/linear/webhook`
- Secret: same value as `LINEAR_WEBHOOK_SECRET`
- Events: at least `Comment` events
5. Save webhook, then test with a comment like `@issue-bot give an opinion on this issue`.

If testing locally, expose your local port with a tunnel (for example `ngrok http 8787`) and use the HTTPS tunnel URL as webhook URL.

## Comment command examples

Assume `AGENT_HANDLE=issue-bot`.

Opinion / review:

```text
@issue-bot give an opinion on this issue definition
```

The agent replies with:
- a concise summary
- a structured decision list where each issue has logical options beneath it

Example decision list lines:

```text
1. **Fact A conflicts with Fact B** (The current definition treats both as source of truth in different sections)
- [ ] (O1) **Use Fact A as source of truth**: This makes validation deterministic and aligns API behavior to a single contract. Choosing this updates the parent issue directly.
- [ ] (O2) **Use Fact B as source of truth**: This prioritizes asynchronous reconciliation and requires eventual consistency handling in processing flow. Choosing this updates the parent issue directly.
- [ ] (O3) **Split into a short discovery sub-issue before finalizing**: This creates an explicit task to validate tradeoffs and return with a concrete recommendation. Choosing this creates a dedicated sub-issue for implementation.
```

Refine the decision list in-thread:

```text
@issue-bot option O2 should include rollout constraints and migration notes
```

Once a decision thread exists, plain text replies in that thread are also treated as refinement input (no `@issue-bot` required).

Split proposal (step 1):

```text
@issue-bot create subissues for frontend, backend, and QA
```

The agent replies with checklist lines like:

```text
- [ ] (S1) API contracts and validation
- [ ] (S2) Frontend settings UI
```

Build plan from checked selections (step 2):

```text
@issue-bot /apply
```

If you checked boxes in the latest bot comment, `/apply` will use those checks automatically.

Or build plan by IDs directly:

```text
@issue-bot /apply S1
@issue-bot /apply O1 O3
```

Execute the plan (step 3):

```text
@issue-bot /go
```

If `/apply` finds remaining/new conflicts, it will post another decision review instead of creating an executable plan.
If everything is resolved, `/apply` explicitly marks the plan as clear for execution.

Edit issue (explicitly allowed action):

```text
@issue-bot /edit issue: rewrite the description with measurable acceptance criteria and rollout plan
```

## Environment variables

See `.env.example` for full list.

Required:

- `LINEAR_API_KEY`
- `LINEAR_WEBHOOK_SECRET`

Recommended:

- `LINEAR_BOT_USER_ID` (prevents self-trigger loops)
- `AGENT_HANDLE` (default: `issue-bot`)
- `DECISION_COMMENT_MODE` (`single` or `per_decision`)
- `OPENAI_API_KEY`
- `PROMPTS_YAML_PATH` (default `config/prompts.yaml`; prompt catalog for all model calls)
- `STREAM_MODEL_RESPONSES` (default `true`; enables live draft streaming updates in the thinking comment)
- `COMMENT_UPDATE_MIN_INTERVAL_MS` (throttle for comment updates)
- `MAX_STREAMING_PREVIEW_CHARS` (caps streamed preview size)
- `DEBUG` (when `true`, emits verbose webhook, agent, and Linear API debug logs)
- `TEAM_NAME_TO_ID_JSON` / `ASSIGNEE_NAME_TO_ID_JSON` (used to map generated team/assignee hints to real IDs for sub-issues)

## Notes

- `DRY_RUN=true` lets you validate behavior without creating/updating issues.
- The agent uses Linear GraphQL directly (`https://api.linear.app/graphql`) and a chat-completions style LLM API endpoint.
- Pending checklists are stored in-memory (per running process). If the service restarts, rerun `opinion` or `split` to regenerate checklists.
- Decision numbering is cumulative per issue while the process is running (for example `1, 2`, then later `3`).
- Streaming is implemented as live updates to the same comment while the model is running. Because generation is structured JSON internally, the live preview is a raw draft and then replaced with the final formatted answer.
- Prompts are externalized in [config/prompts.yaml](/Users/steve/Documents/linear_agent/config/prompts.yaml) for easier tuning.
