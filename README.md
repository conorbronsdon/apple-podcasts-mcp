<div align="center">

# apple-podcasts-mcp

Owner-side Apple Podcasts analytics for AI agents: plays, followers, and per-episode listening, over the Apple Podcasts Connect Reporter protocol. Read-only.

[![npm version](https://img.shields.io/npm/v/@conorbronsdon/apple-podcasts-mcp?style=flat-square)](https://www.npmjs.com/package/@conorbronsdon/apple-podcasts-mcp)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg?style=flat-square)](LICENSE)
[![Node](https://img.shields.io/badge/Node-20.19+-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Glama score](https://glama.ai/mcp/servers/conorbronsdon/apple-podcasts-mcp/badges/score.svg)](https://glama.ai/mcp/servers/conorbronsdon/apple-podcasts-mcp)
[![Podcast](https://img.shields.io/badge/Podcast-Chain_of_Thought-purple?style=flat-square)](https://chainofthought.show/?utm_source=github&utm_medium=referral&utm_campaign=repo-readme&utm_content=apple-podcasts-mcp)
[![X](https://img.shields.io/badge/X-@ConorBronsdon-black?style=flat-square&logo=x)](https://x.com/ConorBronsdon)

</div>

---

An MCP server for the analytics Apple shows the person who owns the show: how many plays an episode got, how far into it people got, and whether the follower count is moving. That data lives behind Apple Podcasts Connect and the Reporter service, and it is not in Apple's public catalog API.

**Nothing here has been checked against a live Apple account.** The protocol is implemented from Apple's Reporter documentation and tested against fixtures written by hand. No request this server sends and no response it parses has been confirmed on the wire. If you run it against a real vendor number, an issue saying what came back is the most useful thing you can send.

**You need an Apple Podcasters Program membership to use this at all.** Reporter identifies you by a *vendor number*, and a vendor number is issued as part of the vendor relationship that Program enrollment creates. A standard free Podcasts Connect account does not have one: its Account → Details page shows an account UUID, which is a different identifier and will not work here. Enrollment costs an annual fee and requires a legal entity with tax and banking details. See [Availability of Apple Podcasts features](https://podcasters.apple.com/support/904-availability-of-apple-podcasts-features).

If you are not enrolled, there is nothing to configure and this server cannot help you — read your numbers in the Analytics section of Podcasts Connect instead.

**Read-only.** Reporter only reads. Nothing this server does can change a show, an episode, or an account.

## What this does not do

This is not the iTunes Search / public catalog API. It does not look up shows by name, read public charts, fetch artwork, or return reviews and ratings. The other "Apple Podcasts" MCP servers I have looked at wrap the public catalog, which needs no credentials. This one needs your vendor number and your access token, and in exchange it returns your own listening data.

It also does not cover:

- **Subscriptions and revenue.** Reporter has `apSubscriptionsSales` and friends. This server does not wrap them.
- **Anything before you had a Podcasts Connect account.** Reporter reports on what Apple recorded for your vendor number.
- **Today.** Apple publishes on a one-to-two day lag, so ranges default to ending two days back.
- **Downloads.** Apple reports plays and listeners, which are not downloads. If you want download counts, use a hosting or prefix analytics source such as [op3-mcp](https://github.com/conorbronsdon/op3-mcp).

## Tools

| Tool | What it returns |
|------|-----------------|
| `apple_podcasts_check_access` | Whether the token works, which vendor numbers it can read, and the token expiry when Apple returns one. No listening data. |
| `apple_podcasts_summary` | Show-level plays, unique listeners, engaged listeners, and time listened over a date range, per period and totalled, with per-show totals when the vendor number covers several shows. Listener counts are devices, not people — see [What the metrics mean](#what-the-metrics-mean). |
| `apple_podcasts_episodes` | Per-episode plays, listener counts and time listened over a date range, rolled up across periods and ranked. |
| `apple_podcasts_followers` | Follower value per period across a range, with the change over the window, if your report has a follower column. Apple's field list [does not include one](#about-the-column-names). |

There is deliberately no "fetch the raw report" tool. Reporter returns one report per date, each with a row per episode and, in the non-worldwide variants, a row per storefront per episode. A month of that is tens of thousands of rows, and handing it to an agent verbatim is how you spend a context window on tab-separated text.

Every tool takes an explicit date range and a cap:

- `max_periods` limits how many Reporter calls a single tool call makes. It must be an integer from 1 to 31; a value outside that range is an `Invalid arguments` tool error, not a silent clamp. Reporter has no range query — one date is one HTTP round trip — so this is a rate-limit guard, not a formality. A range wider than the cap is truncated to the **most recent** periods, and the response says so with `rangeTruncated`.
- `limit` on `apple_podcasts_episodes` caps returned rows. It must be an integer from 1 to 50; a value outside that range is an `Invalid arguments` tool error.
- Ranges default short, ending two days before today: 7 days for Daily, 7 weeks for Weekly, and for Monthly, from the first of the month five months before the end month: six calendar months, the end's partial month included. Each default fits inside the default `max_periods` of 7, so a call with no dates returns a whole window rather than a truncated one.

### Optional agent feedback

`APPLE_PODCASTS_AGENT_FEEDBACK=1` adds a `send_feedback` tool and an optional `intent` field on every tool except `send_feedback`, so agents can report errors, missing capabilities or confusing output. Reports and a call log (tool, intent, outcome, never other arguments; `send_feedback` writes only its report and gets no call-log line) stay in a local folder, `~/.apple-podcasts-mcp/feedback/`, which is owner-only on macOS and Linux; on Windows it inherits the folder's access rules. Read the JSONL files there. An agent-written intent or report can still contain user content, so review the files before sharing them. Off by default; nothing is sent anywhere, and the tools still never write to Apple. See [agent feedback](docs/agent-feedback.md).

## What the metrics mean

Apple's numbers are not headcounts. Podcasts Connect Analytics aggregates "listening and viewing completion rates from unique devices" ([Apple](https://podcasters.apple.com/support/5392-listener-analytics)), so a listener is a device. One person with a phone and a CarPlay head unit can be two.

- **Plays** — times someone pressed play on an episode.
- **Unique listeners** — devices that played more than zero seconds.
- **Engaged listeners** — devices that played at least **20 minutes or 40%** of an episode. That is Apple's threshold for depth. It is not a completion rate, and 40% of an episode is not finishing it.
- **Time listened** — Apple's `Total Listening Hours`, in hours.
- **Followers** — a level, not a flow. See [About the column names](#about-the-column-names) for why this one needs care.

Two things to know before quoting a number:

- **Listener totals over several periods are not a unique audience.** A device that listens on three days is in three daily counts, so a seven-day Daily total counts it three times. For unique listeners over a week or a month, ask for one Weekly or Monthly period. The response carries a `listenersNote` when this applies.
- **Missing is not zero.** Apple [adds noise and withholds small numbers](https://podcasters.apple.com/support/5538-protecting-privacy-listening-reports): a value under 5 is blank, and a row with under 5 listeners is dropped. Those metrics are left out of the response, sums are lower bounds, and a `withheldNote` says so.

## Setup

### 1. Get your vendor number and access token

Both come from the Reporter side of Apple Podcasts, which requires an **Apple Podcasters Program** membership — see the note at the top. A free Podcasts Connect account has neither.

Enrolled accounts get their vendor number and access token through Apple's Reporter tooling, documented in the [Reporter User Guide](https://help.apple.com/itc/podcastsreporterguide/en.lproj/static.html). Reporter needs Java 1.8 or later, and only for these one-off commands:

```bash
java -jar Reporter.jar p=Reporter.properties Sales.generateToken   # asks for your Apple login, prints the token and its expiry date
java -jar Reporter.jar p=Reporter.properties Sales.getVendors      # lists your vendor numbers, once the token is in Reporter.properties
```

`Sales.viewToken` shows the current token and its expiry. Listening reports need the Admin, Finance or Legal role in Podcasts Connect.

Two constraints from Apple's documentation that will bite you:

- **One active token per Apple Account.** Generating a new token immediately expires the previous one. If anything else uses Reporter on this account — another tool, a colleague, a dashboard you set up last year — generating a token here silently breaks it, and the failure looks exactly like expiry.
- **Token management is not meant to be automated.** Apple states these commands "are not intended for automated use and access may be rate limited," so do not script rotation.

> **The `Settings` page this section used to point at does not exist.** An earlier version of these instructions said to find the vendor number and generate an access token under Podcasts Connect → Settings. Podcasts Connect has no Settings page. Its Account section has People, API Keys, and Details, and none of them carries a vendor number. Those instructions were written from Apple's documentation and never checked against the product.
>
> The **API Keys** page there is a different feature and not a substitute: Apple states an API key "allows your hosting provider to publish shows and episodes to Apple Podcasts on your behalf, but they will not have access to your listening analytics." Generating one grants this server nothing, and a key cannot be modified to add services after it is created.

You should now have two values:

- **Access token**: a long string. Copy all of it.
- **Vendor number**: digits, e.g. `87654321`. If what you have looks like `6f1c2e3a-0b4d-4c5e-9f00-123456789abc`, it is the account UUID from Account → Details, not a vendor number, and the server refuses it before calling Apple.

### 2. Install

Requires Node.js 20.19 or later. The package is published on npm, and the config blocks below use `npx`, which fetches it on first run, so there is nothing else to install. To run from source instead, clone and build, then point your client at `node /path/to/apple-podcasts-mcp/dist/index.js`:

```bash
git clone https://github.com/conorbronsdon/apple-podcasts-mcp.git
cd apple-podcasts-mcp
npm install
npm run build
```

### 3. Configure your MCP client

The server reads three environment variables, all set in your client's `env` block:

| Variable | Required | Value |
|----------|----------|-------|
| `APPLE_PODCASTS_ACCESS_TOKEN` | yes | The Reporter access token. |
| `APPLE_PODCASTS_VENDOR_ID` | yes | The vendor number, digits. |
| `APPLE_PODCASTS_ACCOUNT_ID` | no | Only when Reporter answers with code 214. See [below](#if-your-token-can-read-more-than-one-account). |

Leading and trailing whitespace is stripped from each value, so a pasted trailing newline is harmless. After changing any of them, restart the client: the server reads them once, at startup.

#### Claude Code

Add to `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "apple-podcasts": {
      "command": "npx",
      "args": ["-y", "@conorbronsdon/apple-podcasts-mcp"],
      "env": {
        "APPLE_PODCASTS_ACCESS_TOKEN": "your-access-token",
        "APPLE_PODCASTS_VENDOR_ID": "87654321"
      }
    }
  }
}
```

#### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.apple-podcasts]
command = "npx"
args = ["-y", "@conorbronsdon/apple-podcasts-mcp"]
env = { APPLE_PODCASTS_ACCESS_TOKEN = "your-access-token", APPLE_PODCASTS_VENDOR_ID = "87654321" }
```

#### Claude Desktop

Same block as Claude Code, in `claude_desktop_config.json`, then quit and reopen Claude Desktop.

The server starts without credentials so a client can list its tools. It prints a warning naming the missing variable to stderr (your client's MCP log), and each tool call fails with a message naming it.

#### If your token can read more than one account

`APPLE_PODCASTS_ACCOUNT_ID` is optional and most setups do not need it. Set it when Reporter answers with code 214, "this token has access to more than one account; specify an account number" — Reporter will not pick one for you, so every call fails until you name it.

```json
"env": {
  "APPLE_PODCASTS_ACCESS_TOKEN": "your-access-token",
  "APPLE_PODCASTS_VENDOR_ID": "87654321",
  "APPLE_PODCASTS_ACCOUNT_ID": "2011425"
}
```

It is an environment variable rather than a tool argument because it is part of the credential, not part of a question: it does not vary between calls, and putting it in every tool's schema would spend context on an argument almost no one sets. Leave it unset if you have one account — Reporter rejects an empty account field, so the server omits it entirely rather than sending a blank. `apple_podcasts_check_access` echoes back the account number in use.

### 4. Verify

Ask your assistant: **"Check my Apple Podcasts access."** That runs `apple_podcasts_check_access`, which makes one `Sales.getVendors` call (and a best-effort `Sales.viewToken` call for the expiry) and returns no listening data. It proves the token works and shows whether your vendor number is one the token can read — the two failures that look identical from the outside.

A working setup looks like this:

```json
{
  "tokenWorks": true,
  "configuredVendorId": "87654321",
  "configuredVendorIsAuthorized": true,
  "authorizedVendors": ["87654321"],
  "tokenExpires": "2027-06-16"
}
```

- `configuredVendorIsAuthorized: false` means the token works but `APPLE_PODCASTS_VENDOR_ID` is not one of `authorizedVendors`; `configuredVendorHint` says so, and says when the value is the account UUID. Use one from that list. If the vendor list comes back empty, `configuredVendorIsAuthorized` is absent, and the hint appears only for a UUID. This tool runs with any vendor value, so it works even when the others refuse a UUID.
- `tokenExpiryNote` in place of `tokenExpires` means Apple did not return an expiry for this account. The token still works; track the 180-day date yourself.

### 5. If it fails

Every message below is one this server produces. Reporter errors start with `Apple Reporter error (<code>) on <command>:`. No message includes the access token; bodies quoted back from the network have anything token-shaped replaced with `[redacted]`.

| Message starts with | What it means | Fix |
|---------------------|---------------|-----|
| `Apple Podcasts credentials are not configured: <VARIABLE> is not set`, or `… APPLE_PODCASTS_ACCESS_TOKEN and APPLE_PODCASTS_VENDOR_ID are not set` when neither is set | The named variable or variables did not reach the server process. No request was made. | Add it to the `env` block of the config your client actually reads, then restart the client. |
| `APPLE_PODCASTS_VENDOR_ID is set to a UUID` | The vendor number is the account UUID from Account → Details. No request was made. If another problem is found too, such as a missing token, both are reported in one message. `apple_podcasts_check_access` skips this check, so it can still list the vendor numbers the token reads. | Run `apple_podcasts_check_access` and use one of `authorizedVendors`. |
| `Apple Reporter error (123) … Access token is expired` | The token is past its 180 days. | [Rotate it](#token-rotation-every-180-days). |
| `Apple Reporter error (124)`, `(125)` or `(132)`, or HTTP 401/403: `Access token is missing, malformed, or rejected` | Apple rejected the token. | Copy the whole token again. A token is also replaced when anyone generates a new one on the same Apple Account; Apple's documentation does not say which code that returns, so check this too. |
| `Apple Reporter error (200)` or `(300)`: `Invalid vendor number` | The token works but cannot read this vendor number. | Run `apple_podcasts_check_access` and use one of `authorizedVendors`. |
| `Apple Reporter error (214)`: `This access token has access to more than one Apple account` | Reporter will not pick an account for you. | Set `APPLE_PODCASTS_ACCOUNT_ID`. `Sales.getAccounts` in Reporter lists the numbers. |
| `Apple Reporter error (215)` or `(216)`: `Account number … is not one this access token can read` | `APPLE_PODCASTS_ACCOUNT_ID` is wrong. | Correct it, or unset it if the token reaches only one account. |
| `Apple Reporter error (0) on Sales.getVendors: Reporter answered with a body that is not a vendor list` | Something other than Reporter answered: a proxy, firewall, captive portal or maintenance page. | Retry later, or from a network that reaches `reportingitc-reporter.apple.com` directly. |
| `Apple Reporter error (0) … Network error reaching Reporter` | The request did not reach Apple (DNS, TLS, offline, or the 60-second timeout). | Check the network from the machine running the server. |
| `Apple Reporter error (0) on Sales.getReport: Reporter answered with a body that is not a tab-separated report` | As above: something other than Reporter answered, or Reporter replied in a form this server does not know. The message quotes the start of the body. | Retry from another network. If the body looks like Apple's, please open an issue with it, minus anything private. |
| `Apple Reporter error (117)`: `Apple's reports are delayed` | Apple is late producing the report. The message quotes Apple's retry time if it gave one. | Wait, or use an earlier end date. |
| `Apple Reporter error (429)` or `(503)`: `Apple is throttling requests` | Too many calls, or Reporter is down. | Narrow the range or lower `max_periods`, and retry later. |
| `Invalid arguments for tool …` | An argument is out of range, e.g. `max_periods` above 31. | Fix the argument; nothing was sent. |
| `Invalid arguments for tool …`, with `Unknown argument "…"` | The tool has no argument with that name. The message lists the valid ones. | Fix the name; nothing was sent. |
| `Could not parse start date` / `Could not parse end date` | The date is not `YYYY-MM-DD` (or `YYYY-MM` for Monthly), or is not a real calendar day. | Fix the date. |

A response with a `note` that begins `No request was made to Apple` is not an error: the range contains no report date (for example, a Weekly range with no Sunday in it). A `note` that begins `Apple returned no report` means the requests were made and Apple had nothing for those dates. `missing` gives the reason for each one: not published, past the retention window (daily 365 days, weekly 52 weeks, monthly 12 months), or temporarily unavailable.

## Token rotation, every 180 days

**Apple Reporter access tokens expire 180 days after you generate one.** This is the thing that will break your setup, and it will break it silently: the server keeps starting, the tools keep listing, and every call starts failing.

When a token expires, tools return:

```
Apple Reporter error (123) on Sales.getReport: Access token is expired. Reporter tokens
last 180 days. Issue a new one with Reporter's generateToken command and update
APPLE_PODCASTS_ACCESS_TOKEN. Note that Apple allows one active token per Apple Account,
so rotating breaks anything else on the account that uses Reporter. See the token
rotation section of the README.
```

To rotate:

1. Issue a new token with Reporter's `generateToken`, per the [Reporter User Guide](https://help.apple.com/itc/podcastsreporterguide/en.lproj/static.html).
2. The old one stops working the moment the new one exists, so do this when you can update the config in the same sitting.
3. Replace `APPLE_PODCASTS_ACCESS_TOKEN` wherever you set it, and restart the MCP client so it picks up the new environment.

**Rotation is account-wide, not per-application.** Apple allows one active token per Apple Account. Anything else on the account that talks to Reporter will start failing the moment you rotate here, with the same code 123 this server reports. If more than one thing needs Reporter access, they have to share a token and rotate together.

Two things worth doing when you set this up:

- Run `apple_podcasts_check_access` and note the `tokenExpires` date if Apple returns one. Not every account gets an expiry back from `Sales.viewToken`; when it does not, the response says so and you should track the date yourself.
- Put a calendar reminder at day 170. Rotation is 30 seconds of work; discovering it expired mid-analysis is not.

Expiry (code 123) and a rejected token (code 124) are separate error types here, because the fix is different: one means rotate, the other means you pasted it wrong.

## Worked example

> **You:** How did the show do on Apple last week, and which episodes carried it?

The assistant runs two calls.

`apple_podcasts_summary` with `period: "Daily"`, `start: "2026-07-24"`, `end: "2026-07-30"`:

```json
{
  "reportType": "apShowListeningWorldwide",
  "period": "Daily",
  "requestedRange": { "start": "20260724", "end": "20260730" },
  "periodsReturned": 7,
  "totals": { "plays": 8940, "uniqueListeners": 5620, "engagedListeners": 3810 },
  "totalsNote": "Totals sum the flow metrics (plays, listeners, time listened) across periods. Followers is a level, not a flow, so it is reported per period in the series and is deliberately absent from totals.",
  "series": [
    { "date": "20260724", "rows": 1, "metrics": { "plays": 1204, "followers": 9430 } },
    { "date": "20260725", "rows": 1, "metrics": { "plays": 1530, "followers": 9512 } }
  ],
  "resolvedColumns": { "plays": "Plays", "followers": "Followers" }
}
```

Then `apple_podcasts_episodes` over the same range, `sort_by: "engagedListeners"`, `limit: 5`:

```json
{
  "totalEpisodes": 43,
  "returned": 5,
  "sortedBy": "engagedListeners",
  "episodes": [
    { "episodeId": "1000712346", "episodeName": "What evals actually measure",
      "plays": 830, "uniqueListeners": 635, "engagedListeners": 530 }
  ]
}
```

`engagedListeners` is the interesting one. Plays counts starts; engaged listeners counts the devices that got at least 20 minutes or 40% into the episode. An episode that leads on plays and trails on engagement got clicked, not heard.

(Values above are illustrative. Column names come from your account's report — see the next section.)

## About the column names

Apple publishes the [field list for the listening reports](https://podcasters.apple.com/support/5387-subscription-reports-fields-definitions): `Total Plays`, `Total Listeners`, `Total Engaged Listeners`, `Total Listening Hours`, `Episode Identifier` and so on. No live report has been checked against that list, so this server does not hardcode names. Each metric resolves through an alias table (`src/tsv.ts`) that tries Apple's documented name first, and responses report:

- `resolvedColumns` — which column each metric actually matched in your report. `timeListened` is in hours when it matched `Total Listening Hours`.
- `unmappedColumns` — columns present in the report that this server does not use. Apple's subscriber, non-subscriber and connected breakdowns land here.
- `schemaNote` — present when a metric matched no column, naming the metric. It is unknown, not zero.

If `schemaNote` appears and a renamed column is sitting in `unmappedColumns`, open an issue with the column name and it goes in the alias table.

**Followers may not be available at all.** Apple's Reporter guide says the listening reports cover follower activity, but its field list has no follower column. If your report has none, `apple_podcasts_followers` says so, and the numbers are in the Analytics section of Podcasts Connect. If it has one, the tool returns `resolvedColumn`, `change` (latest minus first) and `sumAcrossPeriods`, and tells you which to read for a running total and which for a per-period count.

## Errors

Reporter is not REST. It answers most failures with a numeric code in the body, frequently under HTTP 200, so a client that trusts the status code will parse an error envelope as a report. This server checks the body. Codes map to typed errors (`src/errors.ts`):

| Error | Reporter code | Means |
|-------|---------------|-------|
| `TokenExpiredError` | 123 | The 180-day clock ran out. Rotate. |
| `TokenInvalidError` | 124, 125, 132, HTTP 401/403 | Token missing, malformed, or rejected. |
| `VendorError` | 200, 300 | The vendor number is not one this token can read. Run `apple_podcasts_check_access`. |
| `AccountError` | 214, 215, 216 | The token reaches several Apple accounts and Reporter will not choose, or the account number given is wrong. Set `APPLE_PODCASTS_ACCOUNT_ID`. |
| `NoDataError` | 209, 211, 213 | Valid request, no report for that period: past the retention window (209), unexpectedly unavailable, try later (211), or nothing published (213). |
| `ReportDelayedError` | 117 | Apple is late producing the report. A subclass of `RateLimitError`. |
| `RateLimitError` | HTTP 429/503 | Apple is throttling. Narrow the range. |
| `BadRequestError` | 201–208 | Bad report type, date type, or combination. |
| `ReporterError` | anything else | Base class, also used for network failures. |

`NoDataError` is handled rather than raised when it happens mid-range: the date is recorded under `missingPeriods` with the reason, and the rest of the range still returns. `ReportDelayedError` after at least one fetched report stops the range there, returns what was fetched, and lists the remaining dates as not requested. A range that comes back completely empty gets an explanation, not a page of zeros.

A range that produces no Reporter dates at all is a separate answer. Weekly reports are keyed to the Sunday that ends the week, so a Monday-to-Friday Weekly range contains no report date and nothing is sent to Apple. The response says that, rather than blaming Apple's publishing lag for a request that was never made.

## Protocol notes

Reporter takes an HTTP POST with a single form-encoded field, `jsonRequest`, holding a JSON document with the token and a bracketed command:

```
POST https://reportingitc-reporter.apple.com/reportservice/sales/v1
Content-Type: application/x-www-form-urlencoded

jsonRequest={"accesstoken":"...","version":"2.2","mode":"Robot.XML",
             "queryInput":"[p=Reporter.properties, Sales.getReport, 87654321,apShowListeningWorldwide,Summary,Daily,20260728]"}
```

Version `2.2` matters: token-based auth (`generateToken`) requires Reporter 2.2 or later, and an older version string gets the token rejected. Successful reports come back gzipped (`Content-Type: application/a-gzip`) as tab-separated text with one header line and no quoting.

When `APPLE_PODCASTS_ACCOUNT_ID` is set, an `account` field joins the same JSON document. It is left out when unset: Reporter treats an empty `account` as an error rather than as "no preference".

Apple's own client is a Java jar. This server reimplements the wire protocol directly, so there is no JVM anywhere in the dependency tree. Apple's reference: [Reporter User Guide](https://help.apple.com/itc/podcastsreporterguide/).

## Development

```bash
git clone https://github.com/conorbronsdon/apple-podcasts-mcp.git
cd apple-podcasts-mcp
npm install
npm run build
npm test
```

Run locally:

```bash
APPLE_PODCASTS_ACCESS_TOKEN=... APPLE_PODCASTS_VENDOR_ID=... npm start
```

Tests stub `fetch` and run against hand-built fixtures in `src/__tests__/fixtures/`. No test touches Apple. Read the provenance comment at the top of the fixtures file before treating its column names as Apple's schema: the fixtures pin the parsing, aggregation, date, and error paths, which is what they exist for. They were written to match Apple's documented response shape, not captured from an account, and neither was the reference implementation this was ported from.

### Releasing

`.github/workflows/publish.yml` publishes on a version bump using npm Trusted Publishing. Trusted Publishing is configured per package on npmjs.com, so **the first publish has to be done by hand** (`npm publish --access public`) or with a granular access token. Until the package exists and this repository is registered as its trusted publisher, the workflow runs and fails at the publish step. The workflow header has the steps.

## Contributing

Issues and pull requests welcome. Three things are especially useful, in order:

- **Anything at all from a live account.** No response this server parses has been verified against real Apple data — the implementation reads Apple's documentation and the tests run on fixtures. If you point it at a real vendor number, say what happened, working or not. That is the gap nothing else here closes.
- **Column names from a real account.** If a metric you care about shows up in `unmappedColumns`, or your report has a follower column, post the column name. Apple's published list has not been checked against a real report.
- **A Reporter code this server maps badly.** Include the code and Apple's message.

Keep the read-only contract, and keep new tools bounded — an explicit range and a row cap, no raw dumps.

## About

Built and maintained by [Conor Bronsdon](https://github.com/conorbronsdon). I host the [Chain of Thought](https://chainofthought.show/?utm_source=github&utm_medium=referral&utm_campaign=repo-readme&utm_content=apple-podcasts-mcp) podcast, which covers AI infrastructure, developer tools, and how practitioners actually use this stuff. I built this because Apple has the listening data that matters for a show and the only supported way to get it was a Java jar and a spreadsheet.

Companion tools:

- [op3-mcp](https://github.com/conorbronsdon/op3-mcp): OP3 download analytics — geography, apps, per-episode downloads. Downloads where this covers plays.
- [Transistor MCP](https://mcp.transistor.fm): Transistor.fm's official MCP server. Episodes, publishing, and analytics.
- [podcastindex-mcp](https://github.com/conorbronsdon/podcastindex-mcp): the Podcast Index MCP server, search by person or topic, trending shows, feed health.
- [podcast-benchmark](https://github.com/conorbronsdon/podcast-benchmark): benchmark your show against peers on public signals.
- [ai-tools-for-creators](https://github.com/conorbronsdon/ai-tools-for-creators): a curated list of AI skills and MCP servers for people who ship ideas for a living.

More at [chainofthought.show](https://chainofthought.show/?utm_source=github&utm_medium=referral&utm_campaign=repo-readme&utm_content=apple-podcasts-mcp) and on [X](https://x.com/ConorBronsdon).

---

## Disclaimer

*This is an independent personal project, not affiliated with, sponsored by, or endorsed by Apple Inc. All views expressed are my own.*

## License

Apache-2.0
