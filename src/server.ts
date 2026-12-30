import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ReporterClient } from "./client.js";
import { resolveRange } from "./dates.js";
import { ReporterError } from "./errors.js";
import {
  hasWithheldValues,
  rollupEpisodes,
  splitByShow,
  stripNulls,
  summarize,
  trend,
} from "./shape.js";
import { strictInput } from "./strict-input.js";
import { resolveColumns, unmappedColumns, type MetricKey } from "./tsv.js";
import { PERIODS, REPORT_TYPES, type Period } from "./types.js";

const VERSION = "0.3.1";

const json = (data: unknown) => ({
  content: [
    { type: "text" as const, text: JSON.stringify(stripNulls(data), null, 2) },
  ],
});

const errorResult = (message: string) => ({
  isError: true as const,
  content: [{ type: "text" as const, text: message }],
});

const UUID_VENDOR_PROBLEM =
  "APPLE_PODCASTS_VENDOR_ID is set to a UUID. That is the account identifier from Podcasts Connect > Account > Details, not a Reporter vendor number: vendor numbers are digits, e.g. 87654321, and are issued with an Apple Podcasters Program membership. No request was made to Apple.";

/**
 * What is wrong with the configured credentials before any request is made,
 * or undefined when nothing is. Reports every problem it finds, not just the
 * first, and names variables without ever including a credential's value.
 */
export function credentialProblem(
  client: ReporterClient,
  opts: {
    /**
     * Reject a UUID-shaped vendor number. Off only for the access check, which
     * needs just the token and is the tool that lists the right vendor number.
     */
    checkVendorShape?: boolean;
  } = {},
): string | undefined {
  const problems: string[] = [];
  const missing = client.missingCredentials;
  if (missing.length) {
    const names = missing.join(" and ");
    const [verb, pronoun] = missing.length > 1 ? ["are", "them"] : ["is", "it"];
    problems.push(
      `Apple Podcasts credentials are not configured: ${names} ${verb} not set. Set ${pronoun} in the "env" block of your MCP client config and restart the client. Both APPLE_PODCASTS_ACCESS_TOKEN and APPLE_PODCASTS_VENDOR_ID require an Apple Podcasters Program membership — the token comes from Reporter's generateToken command and expires 180 days after you create it. See the Setup section of the README.`,
    );
  }
  if (opts.checkVendorShape !== false && client.vendorIdIsAccountUuid) {
    problems.push(UUID_VENDOR_PROBLEM);
  }
  return problems.length ? problems.join(" ") : undefined;
}

/**
 * The stderr lines printed at startup when the credentials are not usable,
 * or an empty list when they are. Decided from the client, which trims, so a
 * whitespace-only value warns too. Like `credentialProblem`, it reports every
 * problem and never prints a credential's value.
 */
export function startupWarnings(client: ReporterClient): string[] {
  const lines: string[] = [];
  const missing = client.missingCredentials;
  if (missing.length) {
    const sources = [
      missing.includes("APPLE_PODCASTS_ACCESS_TOKEN")
        ? "The access token comes from Reporter's generateToken command and expires after 180 days."
        : null,
      missing.includes("APPLE_PODCASTS_VENDOR_ID")
        ? "The vendor number comes from the vendor relationship an Apple Podcasters Program membership creates."
        : null,
    ].filter(Boolean);
    lines.push(
      `Warning: ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set. Tools will error until configured.`,
      `${sources.join(" ")} Both credentials require an Apple Podcasters Program membership; a free Podcasts Connect account has neither. See README.md.`,
    );
  }
  if (client.vendorIdIsAccountUuid) {
    lines.push(
      "Warning: APPLE_PODCASTS_VENDOR_ID is a UUID, not a Reporter vendor number (digits, e.g. 87654321). Tools will error until it is replaced. See README.md.",
    );
  }
  return lines;
}

/**
 * Every tool goes through here so a Reporter failure becomes a readable
 * message instead of a stack trace, and so a missing credential is caught
 * before a pointless round trip to Apple.
 */
async function guard(
  client: ReporterClient,
  fn: () => Promise<ReturnType<typeof json>>,
  opts: { checkVendorShape?: boolean } = {},
): Promise<ReturnType<typeof json> | ReturnType<typeof errorResult>> {
  const problem = credentialProblem(client, opts);
  if (problem) return errorResult(problem);
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ReporterError) return errorResult(err.message);
    return errorResult(
      err instanceof Error ? err.message : String(err),
    );
  }
}

const periodArg = z
  .enum(PERIODS)
  .optional()
  .default("Daily")
  .describe(
    "Reporter period. Daily and Weekly take YYYY-MM-DD dates; Monthly takes YYYY-MM. Weekly dates are Apple's week-ending Sundays.",
  );

const startArg = z
  .string()
  .optional()
  .describe(
    "Start of the range, YYYY-MM-DD (or YYYY-MM for Monthly). Defaults to 7 days back for Daily, 7 weeks for Weekly, and for Monthly the first of the month five months before the end month: six calendar months, the end's partial month included. Each default fits the default max_periods of 7.",
  );

const endArg = z
  .string()
  .optional()
  .describe(
    "End of the range, YYYY-MM-DD (or YYYY-MM for Monthly). Defaults to 2 days ago, because Apple publishes reports on a lag.",
  );

export const PERIOD_CAP = 31;
export const EPISODE_ROW_CAP = 50;

const maxPeriodsArg = (fallback: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(PERIOD_CAP)
    .optional()
    .default(fallback)
    .describe(
      `How many periods to fetch, an integer from 1 to ${PERIOD_CAP}. Reporter has no range query, so each period is a separate call to Apple and a wide range will hit their throttle. Default ${fallback}. Ranges longer than this are truncated to the most recent periods.`,
    );

/**
 * MCP tool annotations shared by every tool. The spec's defaults are the
 * unsafe values (readOnlyHint false, destructiveHint true, openWorldHint
 * true), so a client that sees no annotations has to assume a tool can write.
 * Every tool here only reads from Apple's Reporter service, which is an
 * external system, so: read-only, non-destructive, idempotent, open-world.
 */
export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/**
 * The answer for a range that produced no Reporter dates at all.
 *
 * A Weekly range with no week-ending Sunday in it — say Monday to Friday —
 * expands to zero dates, so nothing is ever sent to Apple. Answering that with
 * the "Apple returned no report" note would invent a cause for a request that
 * never left the process, and send the user looking at Apple's publishing lag
 * for a range they can fix themselves.
 */
const emptyRangeNote = (period: Period, start: string, end: string): string =>
  period === "Weekly"
    ? `No request was made to Apple. Weekly reports are keyed to the Sunday that ends the week, and no Sunday falls between ${start} and ${end}, so this range contains no report date. Widen the range to include a Sunday, or use the Daily period.`
    : `No request was made to Apple: no ${period} report date falls between ${start} and ${end}.`;

/**
 * The metric columns an episode report is expected to carry. Followers is not
 * among them: Apple reports followers for the show, not per episode.
 *
 * Resolving none of these is the signal that Apple renamed the columns, which
 * is what `schemaNote` reports.
 */
const EPISODE_METRICS: readonly MetricKey[] = [
  "plays",
  "uniqueListeners",
  "engagedListeners",
  "timeListened",
];

const SCHEMA_NOTE =
  "None of the known metric columns were found in this report. Apple may have renamed them; see unmappedColumns below for what the report actually contains.";

/**
 * Says when metrics are missing because no column matched. A partial miss needs
 * saying too: the other metrics still look healthy, so an absent one would
 * otherwise read as Apple having no data. Followers is excluded, because
 * Apple's field list for these reports does not include it.
 */
function schemaNote(
  resolved: Partial<Record<MetricKey, string>>,
): string | undefined {
  const missing = EPISODE_METRICS.filter((k) => !resolved[k]);
  if (missing.length === 0) return undefined;
  if (missing.length === EPISODE_METRICS.length && !resolved.followers) {
    return SCHEMA_NOTE;
  }
  return `No column in this report matched ${missing.join(", ")}, so ${missing.length > 1 ? "those metrics are" : "that metric is"} unknown, not zero. Check unmappedColumns for a renamed column.`;
}

const WITHHELD_NOTE =
  "Apple withholds small numbers for privacy: values under 5 are blank and rows with under 5 listeners are dropped. A metric that is absent here is unknown, not zero, and sums are lower bounds.";

const LISTENER_SUM_NOTE =
  "Listener counts are unique only within one report row. Summed across periods, shows or storefronts, a device is counted once for each, so the sum is not a unique audience. For unique listeners over a week or month, request a single Weekly or Monthly period.";

const NO_REPORT_NOTE =
  "Apple returned no report for any period in this range. The reason for each date is under missing. Reports lag by one to two days and are not published for periods with no activity.";

const SUMMARY_METRICS: readonly MetricKey[] = [
  "plays",
  "uniqueListeners",
  "engagedListeners",
  "followers",
  "timeListened",
];

export interface ServerOptions {
  /** Opt-in local agent feedback (stdio only). Runs before any tool registers; see agent-feedback.ts. */
  beforeRegistration?: (server: McpServer) => void;
}

export function createServer(
  client: ReporterClient,
  options: ServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: "apple-podcasts-mcp",
    version: VERSION,
  });

  // Before any registration, so every tool gains `intent`.
  options.beforeRegistration?.(server);

  // --- Credential and access check ---

  server.registerTool(
    "apple_podcasts_check_access",
    {
      description:
        "Verify the configured Apple Podcasts Connect credentials and list the vendor numbers this access token can read. Run this first, and run it whenever another tool reports an auth failure: Reporter access tokens expire 180 days after they are generated, and the failure looks like a permissions problem rather than an expiry. Returns no listening data.",
      inputSchema: strictInput({}),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async () =>
      guard(client, async () => {
        const vendors = await client.getVendors();
        let tokenExpires: string | undefined;
        try {
          tokenExpires = await client.viewToken();
        } catch {
          // Sales.viewToken is not available to every account. A failure here
          // says nothing about whether the token works for reports, which
          // getVendors already proved, so it must not fail the whole check.
        }
        // Also covers a viewToken reply with no date in it, which otherwise
        // left the response with neither field and no word on the expiry.
        const tokenExpiryNote = tokenExpires
          ? undefined
          : "Apple did not return a token expiry for this account. Track the 180-day rotation date yourself.";
        const configured = client.vendor;
        const configuredVendorIsAuthorized = vendors.length
          ? vendors.includes(configured)
          : undefined;
        // The UUID half needs no vendor list: the value is the wrong kind of
        // identifier whatever came back. With an empty list there is no
        // authorizedVendors entry to point at, so that sentence changes, and
        // configuredVendorIsAuthorized stays unset.
        const configuredVendorHint = client.vendorIdIsAccountUuid
          ? `APPLE_PODCASTS_VENDOR_ID is set to a UUID, which is the account identifier from Podcasts Connect > Account > Details, not a vendor number. ${
              vendors.length
                ? "Set it to one of authorizedVendors and restart the MCP client."
                : "The vendor list came back empty, which does not say why. Vendor numbers are digits and are issued with an Apple Podcasters Program membership."
            }`
          : configuredVendorIsAuthorized === false
            ? "APPLE_PODCASTS_VENDOR_ID is not one of authorizedVendors. Set it to one of them and restart the MCP client."
            : undefined;
        return json({
          tokenWorks: true,
          configuredVendorId: configured,
          configuredAccountId: client.account,
          configuredVendorIsAuthorized,
          configuredVendorHint,
          authorizedVendors: vendors,
          tokenExpires,
          tokenExpiryNote,
        });
      }, { checkVendorShape: false }),
  );

  // --- Show-level summary ---

  server.registerTool(
    "apple_podcasts_summary",
    {
      description:
        "Show-level listening summary from Apple Podcasts Connect over a date range: plays, unique listeners, engaged listeners, and time listened, per period and totalled, with a per-show split when the vendor number covers several shows. Listener totals across periods count a returning device once per period; for a unique audience over a week or month, request one Weekly or Monthly period. Apple aggregates listening from unique devices, so listener counts are devices, not people, and an engaged listener is a device that played at least 20 minutes or 40% of an episode. This is the owner-side data Apple's hosting APIs do not expose. Use it for 'how is the show doing on Apple' questions. Keep the range short; each period is a separate call to Apple.",
      inputSchema: strictInput({
        period: periodArg,
        start: startArg,
        end: endArg,
        max_periods: maxPeriodsArg(7),
        worldwide: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Use the worldwide report (one row per show) instead of the per-storefront report (one row per show per storefront). Worldwide is smaller and is what you want unless you need geography.",
          ),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ period, start, end, max_periods, worldwide }) =>
      guard(client, async () => {
        const range = resolveRange({
          period: period as Period,
          start,
          end,
          maxDates: max_periods,
        });
        const reportType = worldwide
          ? REPORT_TYPES["show-worldwide"]
          : REPORT_TYPES.show;

        if (range.dates.length === 0) {
          return json({
            reportType,
            period,
            requestedRange: { start: range.start, end: range.end },
            periodsRequested: 0,
            note: emptyRangeNote(period as Period, range.start, range.end),
          });
        }

        const { reports, missing } = await client.getReportRange({
          reportType,
          period: period as Period,
          dates: range.dates,
        });

        if (reports.length === 0) {
          return json({
            reportType,
            period,
            requestedRange: { start: range.start, end: range.end },
            periodsRequested: range.dates.length,
            note: NO_REPORT_NOTE,
            missing,
          });
        }

        const columns = reports[0].columns;
        const resolvedColumns = resolveColumns(columns, SUMMARY_METRICS);
        const { series, totals } = summarize(reports, SUMMARY_METRICS);
        // Empty totals do not mean an unreadable report: followers is a level
        // and never sums. `schemaNote` answers that from the resolved columns.
        const noTotals = Object.keys(totals).length === 0;
        const shows = splitByShow(reports, SUMMARY_METRICS);

        return json({
          reportType,
          period,
          requestedRange: { start: range.start, end: range.end },
          rangeTruncated: range.truncated || undefined,
          periodsReturned: reports.length,
          missingPeriods: missing.length ? missing : undefined,
          schemaNote: schemaNote(resolvedColumns),
          totals: noTotals ? undefined : totals,
          totalsNote: noTotals
            ? undefined
            :
            "Totals sum the flow metrics (plays, listeners, time listened) across periods. Followers is a level, not a flow, so it is reported per period in the series and is deliberately absent from totals.",
          listenersNote:
            totals.uniqueListeners !== undefined &&
            (reports.length > 1 || !worldwide || shows)
              ? LISTENER_SUM_NOTE
              : undefined,
          withheldNote: hasWithheldValues(reports, SUMMARY_METRICS)
            ? WITHHELD_NOTE
            : undefined,
          showsNote: shows
            ? `This vendor number covers ${shows.length} shows. totals and series combine all of them; shows has each one's own totals${shows.length > EPISODE_ROW_CAP ? `, for the top ${EPISODE_ROW_CAP} by plays` : ""}.`
            : undefined,
          shows: shows?.slice(0, EPISODE_ROW_CAP),
          series,
          resolvedColumns,
          unmappedColumns: unmappedColumns(columns),
        });
      }),
  );

  // --- Per-episode consumption ---

  server.registerTool(
    "apple_podcasts_episodes",
    {
      description:
        "Per-episode listening from Apple Podcasts Connect over a date range: plays, unique listeners, engaged listeners, and time listened for each episode, rolled up across the range and ranked. Answers 'which episodes held attention on Apple'. Apple aggregates from unique devices, so these are device counts, not headcounts, and an engaged listener is a device that played at least 20 minutes or 40% of an episode — a depth threshold, not a completion. Takes an explicit date range and a row cap; both are required to keep the response bounded.",
      inputSchema: strictInput({
        period: periodArg,
        start: startArg,
        end: endArg,
        max_periods: maxPeriodsArg(7),
        limit: z
          .number()
          .int()
          .min(1)
          .max(EPISODE_ROW_CAP)
          .optional()
          .default(10)
          .describe(`Max episodes to return, ranked by sort_by. An integer from 1 to ${EPISODE_ROW_CAP}. Default 10.`),
        sort_by: z
          .enum(["plays", "uniqueListeners", "engagedListeners"])
          .optional()
          .default("plays")
          .describe("Which metric ranks the episodes. Default plays."),
        worldwide: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            "Use the worldwide episode report instead of the per-storefront one. Per-storefront repeats every episode once per country, which is far more rows for the same totals.",
          ),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ period, start, end, max_periods, limit, sort_by, worldwide }) =>
      guard(client, async () => {
        const rowCap = limit;
        const range = resolveRange({
          period: period as Period,
          start,
          end,
          maxDates: max_periods,
        });
        const reportType = worldwide
          ? REPORT_TYPES["episode-worldwide"]
          : REPORT_TYPES.episode;

        if (range.dates.length === 0) {
          return json({
            reportType,
            period,
            requestedRange: { start: range.start, end: range.end },
            periodsRequested: 0,
            note: emptyRangeNote(period as Period, range.start, range.end),
          });
        }

        const { reports, missing } = await client.getReportRange({
          reportType,
          period: period as Period,
          dates: range.dates,
        });

        if (reports.length === 0) {
          return json({
            reportType,
            period,
            requestedRange: { start: range.start, end: range.end },
            note: NO_REPORT_NOTE,
            missing,
          });
        }

        const columns = reports[0].columns;
        const resolvedColumns = resolveColumns(columns, [
          "episodeId",
          "episodeName",
          ...EPISODE_METRICS,
        ]);
        const { episodes, totalEpisodes } = rollupEpisodes(
          reports,
          sort_by,
          rowCap,
        );

        return json({
          reportType,
          period,
          requestedRange: { start: range.start, end: range.end },
          rangeTruncated: range.truncated || undefined,
          periodsReturned: reports.length,
          missingPeriods: missing.length ? missing : undefined,
          sortedBy: sort_by,
          schemaNote: schemaNote(resolvedColumns),
          sortNote: resolvedColumns[sort_by]
            ? undefined
            : `No column matched ${sort_by}, so these episodes are not ranked.`,
          listenersNote:
            resolvedColumns.uniqueListeners &&
            (reports.length > 1 || !worldwide)
              ? LISTENER_SUM_NOTE
              : undefined,
          withheldNote: hasWithheldValues(reports, EPISODE_METRICS)
            ? WITHHELD_NOTE
            : undefined,
          totalEpisodes,
          returned: episodes.length,
          episodes,
          resolvedColumns,
          unmappedColumns: unmappedColumns(columns),
        });
      }),
  );

  // --- Follower trend ---

  server.registerTool(
    "apple_podcasts_followers",
    {
      description:
        "Follower trend for the show on Apple Podcasts over a date range: one value per period plus the change across the window. Use it for 'is my Apple following growing'. Apple's published field list for this report has no follower column, so this may answer that followers are unavailable; the numbers are then only in Podcasts Connect Analytics. Read the resolvedColumn field in the response before interpreting the numbers: a follower column can be a running total or a per-period count, and which one you get changes what 'change' means.",
      inputSchema: strictInput({
        period: periodArg,
        start: startArg,
        end: endArg,
        max_periods: maxPeriodsArg(14),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ period, start, end, max_periods }) =>
      guard(client, async () => {
        const range = resolveRange({
          period: period as Period,
          start,
          end,
          maxDates: max_periods,
        });

        if (range.dates.length === 0) {
          return json({
            period,
            requestedRange: { start: range.start, end: range.end },
            periodsRequested: 0,
            note: emptyRangeNote(period as Period, range.start, range.end),
          });
        }

        const { reports, missing } = await client.getReportRange({
          reportType: REPORT_TYPES["show-worldwide"],
          period: period as Period,
          dates: range.dates,
        });

        if (reports.length === 0) {
          return json({
            period,
            requestedRange: { start: range.start, end: range.end },
            note: NO_REPORT_NOTE,
            missing,
          });
        }

        const columns = reports[0].columns;
        const resolved = resolveColumns(columns, ["followers"]);
        const series = trend(reports, "followers");

        if (!resolved.followers) {
          return json({
            period,
            requestedRange: { start: range.start, end: range.end },
            periodsReturned: reports.length,
            note: "No follower column in this report. Apple's show listening report did not include a column matching any known follower field name, so follower numbers are unavailable here. That matches Apple's published field list for listening reports, which has no follower column. Read followers in the Analytics section of Podcasts Connect.",
            availableColumns: columns,
          });
        }

        return json({
          period,
          requestedRange: { start: range.start, end: range.end },
          rangeTruncated: range.truncated || undefined,
          periodsReturned: reports.length,
          missingPeriods: missing.length ? missing : undefined,
          resolvedColumn: resolved.followers,
          first: series.first,
          latest: series.latest,
          change: series.change,
          sumAcrossPeriods: series.total,
          interpretationNote:
            "If resolvedColumn is a running follower total, read `change`. If it is a per-period new-follower count, read `sumAcrossPeriods` and ignore `change`.",
          series: series.points,
        });
      }),
  );

  return server;
}
