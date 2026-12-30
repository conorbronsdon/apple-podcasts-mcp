import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReporterClient } from "../client.js";
import { createServer } from "../server.js";
import {
  DOCUMENTED_EPISODES_TSV,
  DOCUMENTED_SHOW_TSV,
  DOCUMENTED_TWO_SHOWS_TSV,
  DOCUMENTED_WITHHELD_TSV,
  errorResponse,
  errorXml,
  gzipReport,
  HTML_BLOCK_PAGE_ECHOING_TOKEN,
  HTML_MAINTENANCE_PAGE,
  htmlResponse,
  textResponse,
} from "./fixtures/reports.js";

/**
 * Behaviour that follows from Apple's published documentation: the listening
 * report field list, the privacy thresholds, and the Reporter error table.
 */

afterEach(() => vi.unstubAllGlobals());

/** Call a tool through a real MCP client. `responses` are used in order. */
async function call(
  tool: string,
  args: Record<string, unknown>,
  ...responses: Response[]
) {
  const fetchStub = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected extra request");
    return next;
  });
  vi.stubGlobal("fetch", fetchStub);
  const server = createServer(new ReporterClient("tok", "87654321"));
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const result = await client.callTool({ name: `apple_podcasts_${tool}`, arguments: args });
  await client.close();
  const text = (result.content as { text: string }[])[0].text;
  return {
    isError: Boolean(result.isError),
    text,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: (result.isError ? undefined : JSON.parse(text)) as any,
    requests: fetchStub.mock.calls.length,
  };
}

const oneDay = { start: "2026-12-01", end: "2026-12-01" };
const twoDays = { start: "2026-12-01", end: "2026-12-02" };
const threeDays = { start: "2026-12-01", end: "2026-12-03" };

describe("Apple's documented columns", () => {
  it("reads every total from a show report", async () => {
    const { data } = await call("summary", oneDay, gzipReport(DOCUMENTED_SHOW_TSV));
    expect(data.totals).toEqual({
      plays: 110,
      uniqueListeners: 100,
      engagedListeners: 20,
      timeListened: 10.1,
    });
    expect(data.resolvedColumns).toEqual({
      plays: "Total Plays",
      uniqueListeners: "Total Listeners",
      engagedListeners: "Total Engaged Listeners",
      timeListened: "Total Listening Hours",
    });
    expect(data.schemaNote).toBeUndefined();
    expect(data.shows).toBeUndefined();
  });

  it("keeps same-named episodes of different shows apart, and ranks by engagement", async () => {
    const { data } = await call(
      "episodes",
      { ...oneDay, sort_by: "engagedListeners" },
      gzipReport(DOCUMENTED_EPISODES_TSV),
    );
    expect(
      data.episodes.map((e: Record<string, unknown>) => [e.episodeId, e.showName, e.engagedListeners]),
    ).toEqual([
      ["2002", "Show B", 45],
      ["2001", "Show A", 20],
    ]);
  });

  it("names the metrics it could not find and does not claim a ranking", async () => {
    const report = "Episode Identifier\tEpisode Name\tTotal Plays\n1\tOne\t10\n";
    const { data } = await call(
      "episodes",
      { ...oneDay, sort_by: "engagedListeners" },
      gzipReport(report),
    );
    expect(data.schemaNote).toMatch(/uniqueListeners, engagedListeners, timeListened/);
    expect(data.sortNote).toMatch(/not ranked/);
  });

  it("splits totals by show when the vendor number covers several", async () => {
    const { data } = await call(
      "summary",
      twoDays,
      gzipReport(DOCUMENTED_TWO_SHOWS_TSV),
      gzipReport(DOCUMENTED_TWO_SHOWS_TSV),
    );
    expect(data.totals.plays).toBe(940);
    expect(data.showsNote).toMatch(/covers 2 shows/);
    expect(
      data.shows.map((s: { showId: string; totals: { plays: number } }) => [s.showId, s.totals.plays]),
    ).toEqual([
      ["1002", 720],
      ["1001", 220],
    ]);
  });
});

describe("what the numbers do and do not say", () => {
  it("leaves a withheld metric out instead of reporting zero", async () => {
    const { data } = await call("summary", oneDay, gzipReport(DOCUMENTED_WITHHELD_TSV));
    expect(data.totals).toEqual({ uniqueListeners: 6, timeListened: 0.4 });
    expect(data.series[0].metrics).not.toHaveProperty("plays");
    expect(data.withheldNote).toMatch(/unknown, not zero/);
  });

  it("does not turn a report with no rows into zeros", async () => {
    const header = DOCUMENTED_SHOW_TSV.split("\n")[0] + "\n";
    const { data } = await call("summary", oneDay, gzipReport(header));
    expect(data.totals).toBeUndefined();
    expect(data.withheldNote).toBeDefined();
  });

  it("warns that listeners summed over several days are not a unique audience", async () => {
    const several = await call(
      "summary",
      twoDays,
      gzipReport(DOCUMENTED_SHOW_TSV),
      gzipReport(DOCUMENTED_SHOW_TSV),
    );
    expect(several.data.listenersNote).toMatch(/not a unique audience/);
    const one = await call("summary", oneDay, gzipReport(DOCUMENTED_SHOW_TSV));
    expect(one.data.listenersNote).toBeUndefined();
    const shows = await call("summary", oneDay, gzipReport(DOCUMENTED_TWO_SHOWS_TSV));
    expect(shows.data.listenersNote).toMatch(/shows/);
  });
});

describe("why a date has no report", () => {
  it("gives a different reason for each of Apple's no-report codes", async () => {
    const { data } = await call(
      "summary",
      threeDays,
      errorResponse(errorXml(209, "Report is no longer available.")),
      errorResponse(errorXml(211, "Report is unexpectedly not available. Try again later.")),
      errorResponse(errorXml(213, "There were no sales for the date specified.")),
    );
    expect(data.missing.map((m: { code: number }) => m.code)).toEqual([209, 211, 213]);
    expect(data.missing[0].reason).toMatch(/365 days/);
    expect(data.missing[1].reason).toMatch(/try again later/);
    expect(data.missing[2].reason).toMatch(/no report published/);
  });

  const delayed = () =>
    errorResponse(
      "<Error><Code>117</Code><Message>Listening reports are delayed.</Message><Retry>7200000</Retry></Error>",
    );

  it("keeps the days already fetched when a later one is delayed, and stops there", async () => {
    const { data, requests } = await call(
      "summary",
      threeDays,
      gzipReport(DOCUMENTED_SHOW_TSV),
      delayed(),
    );
    expect(requests).toBe(2);
    expect(data.totals.plays).toBe(110);
    expect(data.missingPeriods[0]).toMatchObject({ date: "20261202", code: 117 });
    expect(data.missingPeriods[1].reason).toMatch(/not requested/);
  });

  it("says delayed, with Apple's retry time, rather than blaming throttling", async () => {
    const { isError, text } = await call("summary", oneDay, delayed());
    expect(isError).toBe(true);
    expect(text).toMatch(/Listening reports are delayed\. \(retry in about 120 minutes\)/);
    expect(text).not.toMatch(/throttl/);
  });

  it("reports an HTTP 429 under its own status, not as Reporter code 117", async () => {
    const { text } = await call("summary", oneDay, textResponse("slow down", 429));
    expect(text).toMatch(/\(429\).*throttling/);
  });

  it("records an empty body as missing instead of as renamed columns", async () => {
    const { data } = await call("summary", oneDay, textResponse(""));
    expect(data.missing[0].reason).toMatch(/empty report body/);
    expect(data).not.toHaveProperty("schemaNote");
  });
});

describe("replies that are not reports", () => {
  it("fails on an HTML page instead of parsing it as a report", async () => {
    const { isError, text } = await call("summary", oneDay, htmlResponse(HTML_MAINTENANCE_PAGE));
    expect(isError).toBe(true);
    expect(text).toMatch(/not a tab-separated report/);
  });

  it("redacts the token when quoting the body", async () => {
    const { text } = await call("summary", oneDay, htmlResponse(HTML_BLOCK_PAGE_ECHOING_TOKEN));
    expect(text).not.toContain("example-token-abc123");
  });

  it("reads a gzipped report whatever its content type says", async () => {
    const gz = await gzipReport(DOCUMENTED_SHOW_TSV).arrayBuffer();
    const { data } = await call(
      "summary",
      oneDay,
      new Response(gz, { headers: { "content-type": "application/octet-stream" } }),
    );
    expect(data.totals.plays).toBe(110);
  });

  it("points an account error at the command that lists accounts", async () => {
    for (const code of [214, 215, 216]) {
      const { text } = await call("summary", oneDay, errorResponse(errorXml(code, "x")));
      expect(text).toMatch(/Sales\.getAccounts/);
      expect(text).toMatch(/APPLE_PODCASTS_ACCOUNT_ID/);
    }
  });
});
