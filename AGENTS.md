# apple-podcasts-mcp

The repository contract for every agent runtime. Codex and other runtimes read this file directly; Claude Code reads it through `CLAUDE.md`, which imports it.

MCP server for Apple Podcasts Connect owner analytics over the Reporter protocol — plays, followers, per-episode listening. Not the public iTunes catalog.

## Architecture
- `src/index.ts` — stdio bootstrap, env var read, lazy-auth warning
- `src/client.ts` — Reporter wire protocol: form-encoded POST of a `jsonRequest` field, gzip decode, per-date range fetch
- `src/errors.ts` — Reporter numeric code -> typed error hierarchy, plus body parsing (XML / JSON / text)
- `src/tsv.ts` — TSV parsing and the column alias table
- `src/dates.ts` — Reporter date formatting and capped range expansion
- `src/shape.ts` — flow-vs-level aggregation, episode rollup, trend series
- `src/server.ts` — 4 tool handlers
- `src/strict-input.ts` — input schema that refuses unknown arguments
- `src/types.ts` — report type and period constants, shared report/range types
- `src/agent-feedback.ts` — opt-in (`APPLE_PODCASTS_AGENT_FEEDBACK=1`, stdio) `send_feedback` tool, `intent` field and local call log; loaded only by `index.ts`, never by `server.ts`. See `docs/agent-feedback.md`
- `src/__tests__/` — vitest, fixtures in `__tests__/fixtures/`

## Key constraints
- Reporter is not REST. Errors come back with a numeric code in the body, often under HTTP 200 — never trust `response.ok` alone.
- `version` must be `"2.2"`. Token auth requires Reporter 2.2+.
- Reporter has no range query: one date is one HTTP call. `max_periods` (an integer from 1 to 31, enforced by the zod schema and advertised in `tools/list`) exists to keep a tool call from making hundreds.
- Never hardcode an Apple column name in a handler. Resolve through `COLUMN_ALIASES` and report `resolvedColumns` / `unmappedColumns`.
- Followers is a level, not a flow. It must not be summed into `totals` — and "no metric columns found" must be decided from the resolved columns, not from empty totals, or a followers-only report reads as unreadable.
- Apple publishes the listening report field list (linked from `src/tsv.ts`). Put a documented name first in its alias list. That list has no follower column.
- A blank cell is a value under 5 that Apple withheld, not zero. Leave the metric out and set `withheldNote`; never fill in 0.
- Unique listeners are unique only within one report row. A sum across periods, shows or storefronts must carry `listenersNote`.
- One vendor number can cover several shows, so a show report can have several rows per period.
- A Weekly range with no Sunday in it expands to zero dates. That is "no request was made", not "Apple had no data"; never explain it with the publishing lag.
- Listener counts are unique devices, not people. An engaged listener is a device that played at least 20 minutes or 40% of an episode — not a completion.
- `account` goes in the request payload only when `APPLE_PODCASTS_ACCOUNT_ID` is set. Reporter 404s on an empty account field.
- Tests must never call Apple. Stub `fetch`.
- Register every tool with `registerTool` and `strictInput({...})`, never a raw shape: zod drops unknown arguments by default, so a mistyped filter would look applied. `src/__tests__/strict-input.test.ts` checks every listed tool.
- Every tool is read-only and declares `READ_ONLY_ANNOTATIONS` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: true`) from `src/server.ts`. Enforced by `src/__tests__/annotations.test.ts`, which reads a real `tools/list`; a new tool without them fails CI. The one exception is `send_feedback`, registered only when `APPLE_PODCASTS_AGENT_FEEDBACK=1`: it writes a local file, so it declares `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` (see `src/agent-feedback.ts`).
- Credential problems that can be found without a request (an unset or whitespace-only variable, a vendor number shaped like the account UUID) are reported by `credentialProblem` in `src/server.ts` before any call to Apple. Those messages name the variable, never its value. Only the UUID shape is rejected locally: digits-only vendor numbers are documented but unconfirmed, and a stricter check would hide the real ones. `apple_podcasts_check_access` skips the vendor check entirely (it needs only the token) so it can always list `authorizedVendors`.
- Never commit a token, a vendor number, or a real report body.

## Development
```bash
npm ci
npm run lint    # tsc --noEmit
npm run build   # tsc -> dist/
npm test        # vitest run
```

## Agent workflow
- Always work on a branch. Never push directly to main.
- CI must pass (lint + build + test).
- Run `npm test` locally before pushing.
