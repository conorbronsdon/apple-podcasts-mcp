import { afterEach, describe, expect, it, vi } from "vitest";
import { ReporterClient } from "../client.js";
import { createServer, startupWarnings } from "../server.js";
import {
  EPISODE_WORLDWIDE_TSV,
  EPISODE_WORLDWIDE_TSV_DAY2,
  ERROR_NO_DATA,
  ERROR_TOKEN_EXPIRED,
  ERROR_TOKEN_EXPIRED_TEXT,
  errorResponse,
  FOLLOWERS_ONLY_TSV,
  gzipReport,
  HTML_MAINTENANCE_PAGE,
  htmlResponse,
  RENAMED_COLUMNS_TSV,
  SHOW_WORLDWIDE_TSV,
  SHOW_WORLDWIDE_TSV_DAY2,
  textResponse,
  VENDORS_TEXT,
  VIEW_TOKEN_TEXT,
} from "./fixtures/reports.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Drive a registered MCP tool's handler directly and parse its result. The MCP
 * SDK stores registered tools on `_registeredTools`; each has a `handler`. The
 * SDK applies zod defaults before dispatch, so parse the input schema here too
 * and exercise the real input path rather than raw args.
 */
async function callTool(
  server: ReturnType<typeof createServer>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; data: any }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools = (server as any)._registeredTools as Record<string, any>;
  const tool = tools[name];
  if (!tool) throw new Error(`tool ${name} not registered`);
  const parsed = tool.inputSchema ? tool.inputSchema.parse(args) : args;
  const result = await tool.handler(parsed, {} as any);
  const text = result.content[0].text as string;
  return {
    isError: Boolean(result.isError),
    text,
    data: result.isError ? undefined : JSON.parse(text),
  };
}

function stubFetch(responder: (call: number) => Response) {
  const bodies: string[] = [];
  let n = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return responder(n++);
    }),
  );
  return bodies;
}

const queryInputOf = (body: string) =>
  JSON.parse(new URLSearchParams(body).get("jsonRequest") ?? "{}").queryInput as string;

const client = () => new ReporterClient("tok", "87654321");

describe("tool registration", () => {
  it("registers exactly the four bounded tools and no raw dump tool", async () => {
    const server = createServer(client());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const names = Object.keys((server as any)._registeredTools).sort();
    expect(names).toEqual([
      "apple_podcasts_check_access",
      "apple_podcasts_episodes",
      "apple_podcasts_followers",
      "apple_podcasts_summary",
    ]);
  });
});

describe("missing credentials", () => {
  it("fails every data tool with a specific message and makes no request", async () => {
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const server = createServer(new ReporterClient("", ""));
    for (const name of [
      "apple_podcasts_summary",
      "apple_podcasts_episodes",
      "apple_podcasts_followers",
      "apple_podcasts_check_access",
    ]) {
      const res = await callTool(server, name);
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/APPLE_PODCASTS_ACCESS_TOKEN/);
      expect(res.text).toMatch(/180 days/);
    }
    expect(bodies).toHaveLength(0);
  });

  it("names only the variable that is missing", async () => {
    stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const noVendor = await callTool(
      createServer(new ReporterClient("tok-SECRET-123", "")),
      "apple_podcasts_summary",
    );
    expect(noVendor.isError).toBe(true);
    expect(noVendor.text).toMatch(
      /^Apple Podcasts credentials are not configured: APPLE_PODCASTS_VENDOR_ID is not set\. Set it in/,
    );
    // The token is set, so it must not be reported missing, and its value
    // must never appear in an error.
    expect(noVendor.text).not.toMatch(/APPLE_PODCASTS_ACCESS_TOKEN is not set/);
    expect(noVendor.text).not.toContain("tok-SECRET-123");

    const noToken = await callTool(
      createServer(new ReporterClient("", "87654321")),
      "apple_podcasts_check_access",
    );
    expect(noToken.text).toMatch(
      /^Apple Podcasts credentials are not configured: APPLE_PODCASTS_ACCESS_TOKEN is not set\. Set it in/,
    );

    const neither = await callTool(
      createServer(new ReporterClient("", "")),
      "apple_podcasts_followers",
    );
    expect(neither.text).toMatch(
      /^Apple Podcasts credentials are not configured: APPLE_PODCASTS_ACCESS_TOKEN and APPLE_PODCASTS_VENDOR_ID are not set\. Set them in/,
    );
  });

  it("rejects a UUID vendor number in the data tools before calling Apple, without echoing it or the token", async () => {
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const uuid = "6f1c2e3a-0b4d-4c5e-9f00-123456789abc";
    const server = createServer(new ReporterClient("tok-SECRET-123", uuid));
    for (const name of [
      "apple_podcasts_summary",
      "apple_podcasts_episodes",
      "apple_podcasts_followers",
    ]) {
      const res = await callTool(server, name);
      expect(res.isError, name).toBe(true);
      expect(res.text, name).toBe(
        "APPLE_PODCASTS_VENDOR_ID is set to a UUID. That is the account identifier from Podcasts Connect > Account > Details, not a Reporter vendor number: vendor numbers are digits, e.g. 87654321, and are issued with an Apple Podcasters Program membership. No request was made to Apple.",
      );
      expect(res.text, name).not.toContain(uuid);
      expect(res.text, name).not.toContain("tok-SECRET-123");
    }
    expect(bodies).toHaveLength(0);
  });

  it("still runs check_access with a UUID vendor number, listing the real vendors with a hint", async () => {
    const bodies = stubFetch((n) => textResponse(n === 0 ? VENDORS_TEXT : VIEW_TOKEN_TEXT));
    const uuid = "6f1c2e3a-0b4d-4c5e-9f00-123456789abc";
    const res = await callTool(
      createServer(new ReporterClient("tok-SECRET-123", uuid)),
      "apple_podcasts_check_access",
    );
    expect(res.isError).toBe(false);
    expect(res.data.tokenWorks).toBe(true);
    expect(res.data.authorizedVendors).toEqual(["87654321", "87654399"]);
    expect(res.data.configuredVendorIsAuthorized).toBe(false);
    expect(res.data.configuredVendorHint).toBe(
      "APPLE_PODCASTS_VENDOR_ID is set to a UUID, which is the account identifier from Podcasts Connect > Account > Details, not a vendor number. Set it to one of authorizedVendors and restart the MCP client.",
    );
    expect(res.text).not.toContain("tok-SECRET-123");
    expect(bodies.map(queryInputOf)).toEqual([
      "[p=Reporter.properties, Sales.getVendors]",
      "[p=Reporter.properties, Sales.viewToken]",
    ]);
  });

  it("check_access still needs the token even though it skips the vendor check", async () => {
    const bodies = stubFetch(() => textResponse(VENDORS_TEXT));
    const res = await callTool(
      createServer(new ReporterClient("", "6f1c2e3a-0b4d-4c5e-9f00-123456789abc")),
      "apple_podcasts_check_access",
    );
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(
      /^Apple Podcasts credentials are not configured: APPLE_PODCASTS_ACCESS_TOKEN is not set\./,
    );
    // The vendor-shape sentence belongs to the data tools only.
    expect(res.text).not.toMatch(/is set to a UUID/);
    expect(bodies).toHaveLength(0);
  });

  it("reports a missing token and a UUID vendor number together", async () => {
    stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const res = await callTool(
      createServer(new ReporterClient(" ", "6f1c2e3a-0b4d-4c5e-9f00-123456789abc")),
      "apple_podcasts_summary",
    );
    expect(res.text).toMatch(
      /^Apple Podcasts credentials are not configured: APPLE_PODCASTS_ACCESS_TOKEN is not set\. .* APPLE_PODCASTS_VENDOR_ID is set to a UUID\. .*No request was made to Apple\.$/,
    );
  });

  it("lets a non-UUID, non-numeric vendor number through to Reporter so check_access can list the real ones", async () => {
    const bodies = stubFetch((n) => textResponse(n === 0 ? VENDORS_TEXT : VIEW_TOKEN_TEXT));
    const res = await callTool(
      createServer(new ReporterClient("tok", "87654321A")),
      "apple_podcasts_check_access",
    );
    expect(res.isError).toBe(false);
    expect(res.data.authorizedVendors).toEqual(["87654321", "87654399"]);
    expect(res.data.configuredVendorIsAuthorized).toBe(false);
    expect(res.data.configuredVendorHint).toBe(
      "APPLE_PODCASTS_VENDOR_ID is not one of authorizedVendors. Set it to one of them and restart the MCP client.",
    );
    expect(bodies.map(queryInputOf)[0]).toBe("[p=Reporter.properties, Sales.getVendors]");
  });
});

describe("startup warnings", () => {
  const MEMBERSHIP =
    "Both credentials require an Apple Podcasters Program membership; a free Podcasts Connect account has neither. See README.md.";
  const TOKEN_SOURCE =
    "The access token comes from Reporter's generateToken command and expires after 180 days.";
  const VENDOR_SOURCE =
    "The vendor number comes from the vendor relationship an Apple Podcasters Program membership creates.";

  it("describes only the token when only the token is missing", () => {
    expect(startupWarnings(new ReporterClient("", "87654321"))).toEqual([
      "Warning: APPLE_PODCASTS_ACCESS_TOKEN is not set. Tools will error until configured.",
      `${TOKEN_SOURCE} ${MEMBERSHIP}`,
    ]);
  });

  it("describes only the vendor number when only the vendor number is missing", () => {
    expect(startupWarnings(new ReporterClient("tok-SECRET-123", " "))).toEqual([
      "Warning: APPLE_PODCASTS_VENDOR_ID is not set. Tools will error until configured.",
      `${VENDOR_SOURCE} ${MEMBERSHIP}`,
    ]);
  });

  it("describes both when both are missing", () => {
    expect(startupWarnings(new ReporterClient("", ""))).toEqual([
      "Warning: APPLE_PODCASTS_ACCESS_TOKEN and APPLE_PODCASTS_VENDOR_ID are not set. Tools will error until configured.",
      `${TOKEN_SOURCE} ${VENDOR_SOURCE} ${MEMBERSHIP}`,
    ]);
  });

  it("warns about a UUID vendor number without printing it, and is silent when configured", () => {
    const uuid = "6f1c2e3a-0b4d-4c5e-9f00-123456789abc";
    const UUID_LINE =
      "Warning: APPLE_PODCASTS_VENDOR_ID is a UUID, not a Reporter vendor number (digits, e.g. 87654321). Tools will error until it is replaced. See README.md.";
    expect(startupWarnings(new ReporterClient("tok-SECRET-123", uuid))).toEqual([UUID_LINE]);
    // Both problems at once: the token warning does not hide the vendor one.
    expect(startupWarnings(new ReporterClient("", uuid))).toEqual([
      "Warning: APPLE_PODCASTS_ACCESS_TOKEN is not set. Tools will error until configured.",
      `${TOKEN_SOURCE} ${MEMBERSHIP}`,
      UUID_LINE,
    ]);
    expect(startupWarnings(new ReporterClient("tok", "87654321"))).toEqual([]);
    expect(startupWarnings(new ReporterClient("tok", "87654321A"))).toEqual([]);
  });
});

describe("apple_podcasts_summary", () => {
  it("sums flow metrics across periods and keeps followers out of totals", async () => {
    stubFetch((n) =>
      gzipReport(n === 0 ? SHOW_WORLDWIDE_TSV : SHOW_WORLDWIDE_TSV_DAY2),
    );
    const { data } = await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-07-28",
      end: "2026-07-29",
    });

    expect(data.periodsReturned).toBe(2);
    expect(data.totals.plays).toBe(1204 + 1530);
    expect(data.totals.uniqueListeners).toBe(812 + 990);
    // Followers is a level. Summing 9,430 + 9,512 would report ~19k followers
    // for a show with ~9.5k, so it must not appear in totals.
    expect(data.totals.followers).toBeUndefined();
    expect(data.series[0].metrics.followers).toBe(9430);
    expect(data.series[1].metrics.followers).toBe(9512);
  });

  it("requests the worldwide report by default and the storefront one on request", async () => {
    let bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-07-28",
      end: "2026-07-28",
    });
    expect(queryInputOf(bodies[0])).toContain("apShowListeningWorldwide");

    vi.unstubAllGlobals();
    bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-07-28",
      end: "2026-07-28",
      worldwide: false,
    });
    expect(queryInputOf(bodies[0])).toContain(",apShowListening,");
  });

  it("caps the number of Apple calls no matter how wide the range", async () => {
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_summary",
      { start: "2026-01-01", end: "2026-07-30", max_periods: 3 },
    );
    expect(bodies).toHaveLength(3);
    expect(data.rangeTruncated).toBe(true);
  });

  it("makes exactly 31 Apple calls at the max_periods cap of 31", async () => {
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-01-01",
      end: "2026-07-30",
      max_periods: 31,
    });
    expect(bodies).toHaveLength(31);
  });

  it("reports missing periods instead of pretending the range was complete", async () => {
    stubFetch((n) =>
      n === 1 ? errorResponse(ERROR_NO_DATA) : gzipReport(SHOW_WORLDWIDE_TSV),
    );
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_summary",
      { start: "2026-07-26", end: "2026-07-28" },
    );
    expect(data.periodsReturned).toBe(2);
    expect(data.missingPeriods).toEqual([
      { date: "20260727", code: 213, reason: "no report published for this period" },
    ]);
  });

  it("explains an empty range rather than returning zeros", async () => {
    stubFetch(() => errorResponse(ERROR_NO_DATA));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_summary",
      { start: "2026-07-28", end: "2026-07-28" },
    );
    expect(data.totals).toBeUndefined();
    expect(data.note).toMatch(/lag/i);
  });

  it("surfaces an expired token as a tool error naming the rotation", async () => {
    stubFetch(() => errorResponse(ERROR_TOKEN_EXPIRED));
    const res = await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-07-28",
      end: "2026-07-28",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/180 days/);
    // Names the actual remedy: Reporter's generateToken, not a Podcasts Connect
    // page. The web UI has no token generator, so pointing there sent people
    // hunting for a screen that does not exist.
    expect(res.text).toMatch(/generateToken/);
    // Rotation is account-wide; the message has to say so or the collateral
    // breakage looks like an unrelated outage.
    expect(res.text).toMatch(/one active token per Apple Account/);
  });

  it("flags renamed columns rather than silently reporting nothing", async () => {
    stubFetch(() => gzipReport(RENAMED_COLUMNS_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_summary",
      { start: "2026-07-28", end: "2026-07-28" },
    );
    expect(data.totals).toBeUndefined();
    expect(data.schemaNote).toMatch(/renamed/);
    expect(data.unmappedColumns).toContain("Total Streams");
    expect(data.resolvedColumns.plays).toBeUndefined();
  });

  it("reads a followers-only report instead of calling it unreadable", async () => {
    // Followers never enters `totals` (it is a level, not a flow), so deciding
    // "no metric columns found" from empty totals contradicts the series in
    // the same response. The renamed-column test cannot catch this: there,
    // totals and resolved columns are both empty.
    stubFetch(() => gzipReport(FOLLOWERS_ONLY_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_summary",
      { start: "2026-07-28", end: "2026-07-28" },
    );

    expect(data.series[0].metrics.followers).toBe(9430);
    expect(data.resolvedColumns.followers).toBe("Followers");
    expect(data.schemaNote).not.toMatch(/None of the known metric columns/);
    // No flow metric resolved, so there is genuinely nothing to total.
    expect(data.totals).toBeUndefined();
    expect(data.totalsNote).toBeUndefined();
  });

  it("says no request was made when a Weekly range holds no Sunday", async () => {
    // 2026-07-27 is a Monday and 2026-07-31 a Friday, so the range expands to
    // zero week-ending dates. Blaming Apple's publishing lag here would
    // explain a request that never left the process.
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_summary",
      { period: "Weekly", start: "2026-07-27", end: "2026-07-31" },
    );

    expect(bodies).toHaveLength(0);
    expect(data.periodsRequested).toBe(0);
    expect(data.note).toMatch(/No request was made to Apple/);
    expect(data.note).toMatch(/Sunday/);
    expect(data.note).not.toMatch(/lag/i);
  });

  it("rejects an unparseable date with a readable error", async () => {
    stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const res = await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "last tuesday",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Could not parse start date/);
  });

  it("rejects an impossible end date before calling Apple, not a rolled-over one", async () => {
    // 2026-04-31 does not exist. Rolled over it was 2026-05-01, a date the
    // caller never asked for, and the tool fetched it.
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const res = await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-04-30",
      end: "2026-04-31",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(
      'Could not parse end date "2026-04-31". Use a calendar date as YYYY-MM-DD (or YYYY-MM for a monthly period).',
    );
    expect(bodies).toHaveLength(0);
  });

  it("still requests exactly the named dates for a real month-end range", async () => {
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const res = await callTool(createServer(client()), "apple_podcasts_summary", {
      start: "2026-04-29",
      end: "2026-04-30",
    });
    expect(res.isError).toBe(false);
    expect(res.data.requestedRange).toEqual({ start: "20260429", end: "20260430" });
    expect(bodies.map(queryInputOf)).toEqual([
      "[p=Reporter.properties, Sales.getReport, 87654321,apShowListeningWorldwide,Summary,Daily,20260429]",
      "[p=Reporter.properties, Sales.getReport, 87654321,apShowListeningWorldwide,Summary,Daily,20260430]",
    ]);
  });

  it("rejects an impossible day on a Monthly range instead of shifting the month", async () => {
    // Rolled over, 2026-02-30 became March and the range gained a month.
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const res = await callTool(createServer(client()), "apple_podcasts_summary", {
      period: "Monthly",
      start: "2026-01",
      end: "2026-02-30",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toBe(
      'Could not parse end date "2026-02-30". Use a calendar date as YYYY-MM-DD (or YYYY-MM for a monthly period).',
    );
    expect(bodies).toHaveLength(0);
  });
});

describe("apple_podcasts_episodes", () => {
  it("rolls the same episode up across periods and ranks by plays", async () => {
    stubFetch((n) =>
      gzipReport(n === 0 ? EPISODE_WORLDWIDE_TSV : EPISODE_WORLDWIDE_TSV_DAY2),
    );
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_episodes",
      { start: "2026-07-28", end: "2026-07-29" },
    );

    expect(data.totalEpisodes).toBe(3);
    expect(data.episodes[0].episodeName).toBe("What evals actually measure");
    expect(data.episodes[0].plays).toBe(610 + 220);
    expect(data.episodes[1].plays).toBe(420 + 380);
    // The episode present in only one period must survive, not be dropped.
    expect(data.episodes[2].plays).toBe(174);
  });

  it("honors sort_by", async () => {
    stubFetch(() => gzipReport(EPISODE_WORLDWIDE_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_episodes",
      { start: "2026-07-28", end: "2026-07-28", sort_by: "engagedListeners" },
    );
    expect(data.sortedBy).toBe("engagedListeners");
    expect(data.episodes[0].engagedListeners).toBe(390);
  });

  it("flags renamed metric columns rather than returning rows with no numbers", async () => {
    stubFetch(() => gzipReport(RENAMED_COLUMNS_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_episodes",
      { start: "2026-07-28", end: "2026-07-28" },
    );
    expect(data.schemaNote).toMatch(/renamed/);
    expect(data.unmappedColumns).toContain("Total Streams");
    expect(data.resolvedColumns.plays).toBeUndefined();
  });

  it("says no request was made when a Weekly range holds no Sunday", async () => {
    const bodies = stubFetch(() => gzipReport(EPISODE_WORLDWIDE_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_episodes",
      { period: "Weekly", start: "2026-07-27", end: "2026-07-31" },
    );
    expect(bodies).toHaveLength(0);
    expect(data.note).toMatch(/No request was made to Apple/);
  });

  it("caps returned rows at 50 while still reporting the true episode count", async () => {
    const header =
      "Date\tEpisode Apple ID\tEpisode Name\tPlays\tUnique Listeners\tEngaged Listeners\n";
    const rows = Array.from(
      { length: 200 },
      (_, i) => `2026-07-28\t100${i}\tEp ${i}\t${200 - i}\t10\t5`,
    ).join("\n");
    stubFetch(() => gzipReport(header + rows + "\n"));

    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_episodes",
      { start: "2026-07-28", end: "2026-07-28", limit: 50 },
    );
    expect(data.returned).toBe(50);
    expect(data.totalEpisodes).toBe(200);
    expect(data.episodes[0].plays).toBe(200);
  });
});

describe("apple_podcasts_followers", () => {
  it("returns a series plus the change across the window", async () => {
    stubFetch((n) =>
      gzipReport(n === 0 ? SHOW_WORLDWIDE_TSV : SHOW_WORLDWIDE_TSV_DAY2),
    );
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_followers",
      { start: "2026-07-28", end: "2026-07-29" },
    );

    expect(data.resolvedColumn).toBe("Followers");
    expect(data.first).toBe(9430);
    expect(data.latest).toBe(9512);
    expect(data.change).toBe(82);
    expect(data.series).toEqual([
      { date: "20260728", value: 9430 },
      { date: "20260729", value: 9512 },
    ]);
    expect(data.interpretationNote).toMatch(/running follower total/);
  });

  it("says no request was made when a Weekly range holds no Sunday", async () => {
    const bodies = stubFetch(() => gzipReport(SHOW_WORLDWIDE_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_followers",
      { period: "Weekly", start: "2026-07-27", end: "2026-07-31" },
    );
    expect(bodies).toHaveLength(0);
    expect(data.note).toMatch(/No request was made to Apple/);
  });

  it("says so plainly when the report has no follower column", async () => {
    stubFetch(() => gzipReport(RENAMED_COLUMNS_TSV));
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_followers",
      { start: "2026-07-28", end: "2026-07-28" },
    );
    expect(data.note).toMatch(/No follower column/);
    expect(data.availableColumns).toContain("Total Streams");
    expect(data.series).toBeUndefined();
  });
});

describe("apple_podcasts_check_access", () => {
  it("reports the authorized vendors and whether the configured one is among them", async () => {
    stubFetch((n) =>
      textResponse(n === 0 ? VENDORS_TEXT : VIEW_TOKEN_TEXT),
    );
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(data.tokenWorks).toBe(true);
    expect(data.authorizedVendors).toEqual(["87654321", "87654399"]);
    expect(data.configuredVendorIsAuthorized).toBe(true);
    expect(data.tokenExpires).toBe("2027-01-24");
    expect(data).not.toHaveProperty("tokenExpiryNote");
    expect(data).not.toHaveProperty("configuredVendorHint");
  });

  it("notes a missing expiry when viewToken answers without a date", async () => {
    stubFetch((n) =>
      textResponse(n === 0 ? VENDORS_TEXT : "Access Token: (hidden)\n"),
    );
    const { data } = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(data.tokenWorks).toBe(true);
    expect(data).not.toHaveProperty("tokenExpires");
    expect(data.tokenExpiryNote).toBe(
      "Apple did not return a token expiry for this account. Track the 180-day rotation date yourself.",
    );
  });

  it("flags a vendor number the token cannot read", async () => {
    stubFetch((n) => textResponse(n === 0 ? VENDORS_TEXT : VIEW_TOKEN_TEXT));
    const { data } = await callTool(
      createServer(new ReporterClient("tok", "11111111")),
      "apple_podcasts_check_access",
    );
    expect(data.configuredVendorIsAuthorized).toBe(false);
  });

  it("reports a plain-text expiry under HTTP 200 as an error, not tokenWorks", async () => {
    stubFetch(() => textResponse(ERROR_TOKEN_EXPIRED_TEXT));
    const res = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^Apple Reporter error \(123\) on Sales\.getVendors: Access token is expired\./);
  });

  it("reports an HTML page under HTTP 200 as an error, not tokenWorks", async () => {
    const bodies = stubFetch(() => htmlResponse(HTML_MAINTENANCE_PAGE));
    const res = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(res.isError).toBe(true);
    expect(res.data).toBeUndefined();
    expect(res.text).not.toContain("tokenWorks");
    expect(res.text.split(" Body began: ")[0]).toBe(
      "Apple Reporter error (0) on Sales.getVendors: Reporter answered with a body that is not a vendor list and carries no Reporter error code, so the token could not be verified. Possible causes: an HTML maintenance page, a proxy, firewall or captive-portal page, or a Reporter reply this server does not recognise. Retry later, or from a network that reaches reportingitc-reporter.apple.com directly; if it persists, check the token with Reporter's viewToken command.",
    );
    // Stops at getVendors: viewToken is never asked to vouch for the token.
    expect(bodies.map(queryInputOf)).toEqual([
      "[p=Reporter.properties, Sales.getVendors]",
    ]);
  });

  it("reports tokenWorks for a real vendor list and an empty body alike", async () => {
    stubFetch((n) => textResponse(n === 0 ? "87654321\n" : VIEW_TOKEN_TEXT));
    const listed = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(listed.isError).toBe(false);
    expect(listed.data.tokenWorks).toBe(true);
    expect(listed.data.authorizedVendors).toEqual(["87654321"]);
    expect(listed.data.configuredVendorIsAuthorized).toBe(true);

    // Empty body: unchanged behaviour. What Reporter sends for a token with no
    // vendors is unconfirmed, so the check makes no claim about the vendor.
    stubFetch((n) => textResponse(n === 0 ? "" : VIEW_TOKEN_TEXT));
    const empty = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(empty.isError).toBe(false);
    expect(empty.data.tokenWorks).toBe(true);
    expect(empty.data.authorizedVendors).toEqual([]);
    expect(empty.data.configuredVendorIsAuthorized).toBeUndefined();
    expect(empty.data).not.toHaveProperty("configuredVendorHint");
    // viewToken is still consulted, so the expiry date is still reported.
    expect(empty.data.tokenExpires).toBe("2027-01-24");
  });

  it("gives the UUID hint on an empty vendor list, with no claim about authorization", async () => {
    stubFetch((n) => textResponse(n === 0 ? "" : VIEW_TOKEN_TEXT));
    const { data } = await callTool(
      createServer(new ReporterClient("tok", "6f1c2e3a-0b4d-4c5e-9f00-123456789abc")),
      "apple_podcasts_check_access",
    );
    expect(data.tokenWorks).toBe(true);
    expect(data.authorizedVendors).toEqual([]);
    expect(data).not.toHaveProperty("configuredVendorIsAuthorized");
    expect(data.configuredVendorHint).toBe(
      "APPLE_PODCASTS_VENDOR_ID is set to a UUID, which is the account identifier from Podcasts Connect > Account > Details, not a vendor number. The vendor list came back empty, which does not say why. Vendor numbers are digits and are issued with an Apple Podcasters Program membership.",
    );
  });

  it("still succeeds when viewToken is unavailable for the account", async () => {
    // viewToken failing says nothing about report access, which getVendors
    // already proved. Failing the whole check here would send users chasing a
    // credential problem they do not have.
    stubFetch((n) =>
      n === 0 ? textResponse(VENDORS_TEXT) : errorResponse(ERROR_TOKEN_EXPIRED),
    );
    const res = await callTool(
      createServer(client()),
      "apple_podcasts_check_access",
    );
    expect(res.isError).toBe(false);
    expect(res.data.tokenWorks).toBe(true);
    expect(res.data.tokenExpires).toBeUndefined();
    expect(res.data.tokenExpiryNote).toMatch(/180-day/);
  });
});
