import { gunzipSync } from "node:zlib";
import {
  isReporterErrorBody,
  mapReporterError,
  NoDataError,
  parseReporterError,
  redactSecrets,
  ReportDelayedError,
  ReporterError,
} from "./errors.js";
import { parseTsv } from "./tsv.js";
import type {
  FetchedReport,
  MissingReport,
  Period,
  RangeResult,
} from "./types.js";

const SALES_URL =
  "https://reportingitc-reporter.apple.com/reportservice/sales/v1";

/** Reporter protocol version. `generateToken` auth requires 2.2 or later. */
const REPORTER_VERSION = "2.2";

const VERSION = "0.3.1";

/**
 * Client for Apple Podcasts Connect's Reporter service.
 *
 * Reporter is not a REST API. Every call is an HTTP POST of a single
 * form-encoded field, `jsonRequest`, whose value is a JSON document carrying
 * the access token and a bracketed command string:
 *
 *   jsonRequest={"accesstoken":"...","version":"2.2","mode":"Robot.XML",
 *                "queryInput":"[p=Reporter.properties, Sales.getReport, 1234,apShowListening,Summary,Daily,20260731]"}
 *
 * A successful report comes back gzipped (Content-Type: application/a-gzip)
 * with a tab-separated body. Failures come back as XML or text carrying a
 * numeric Reporter code, sometimes under HTTP 200. See `errors.ts`.
 *
 * Ported from a reference Python implementation of the same wire protocol,
 * written to avoid Apple's Reporter.jar. That reference has not itself been
 * exercised against a live Apple account, so treat the request shape as read
 * from Apple's documentation rather than confirmed on the wire.
 */
export class ReporterClient {
  private accessToken: string;
  private vendorId: string;
  private opts: {
    /**
     * Apple account number. Only needed when the access token can read more
     * than one account, which Reporter reports as code 214. Omitted from the
     * payload when empty: Reporter answers an empty `account` with a 404.
     */
    accountId?: string;
    timeoutMs?: number;
  };

  /**
   * Credentials are trimmed. A value pasted into a JSON or TOML config often
   * carries a trailing space or newline, and Reporter would reject the padded
   * token as invalid (code 124) with nothing pointing at the whitespace.
   */
  constructor(
    accessToken: string,
    vendorId: string,
    opts: { accountId?: string; timeoutMs?: number } = {},
  ) {
    this.accessToken = accessToken.trim();
    this.vendorId = vendorId.trim();
    this.opts = { ...opts, accountId: opts.accountId?.trim() };
  }

  /** Names of the required environment variables that are empty. */
  get missingCredentials(): string[] {
    return [
      this.accessToken ? null : "APPLE_PODCASTS_ACCESS_TOKEN",
      this.vendorId ? null : "APPLE_PODCASTS_VENDOR_ID",
    ].filter((n): n is string => n !== null);
  }

  /**
   * True when the vendor number is UUID-shaped, which is the documented wrong
   * value: the account UUID from Podcasts Connect > Account > Details. Only
   * that shape is rejected locally. Apple documents vendor numbers as digits,
   * but no live account has confirmed it, so anything else goes to Reporter,
   * and `apple_podcasts_check_access` can still list the vendors the token
   * reads rather than being blocked by a guess.
   */
  get vendorIdIsAccountUuid(): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      this.vendorId,
    );
  }

  /** The configured account number, if any. Surfaced by the access check. */
  get account(): string | undefined {
    return this.opts.accountId || undefined;
  }

  /** True when both credentials are present. Tools check this before calling. */
  get isConfigured(): boolean {
    return Boolean(this.accessToken && this.vendorId);
  }

  get vendor(): string {
    return this.vendorId;
  }

  /**
   * POST one Reporter command and return the decoded body.
   *
   * `command` is the inner command only ("Sales.getReport, 123,...") — the
   * properties prefix is added here so every call site cannot forget it.
   */
  private async post(
    command: string,
    opts: { mode?: "Robot.XML" | "Normal"; date?: string } = {},
  ): Promise<string> {
    const commandName = command.split(",")[0].trim();
    const jsonRequest = JSON.stringify({
      accesstoken: this.accessToken,
      version: REPORTER_VERSION,
      mode: opts.mode ?? "Robot.XML",
      // Only present when configured. An empty account field is not the same
      // as no account field: Reporter answers the empty one with a 404.
      ...(this.opts.accountId ? { account: this.opts.accountId } : {}),
      queryInput: `[p=Reporter.properties, ${command}]`,
    });

    const body = new URLSearchParams({ jsonRequest }).toString();

    let response: Response;
    try {
      response = await fetch(SALES_URL, {
        method: "POST",
        headers: {
          Accept: "text/html,image/gif,image/jpeg; q=.2, */*; q=.2",
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": `apple-podcasts-mcp/${VERSION}`,
        },
        body,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60000),
      });
    } catch (err) {
      throw new ReporterError(
        0,
        `Network error reaching Reporter: ${err instanceof Error ? err.message : String(err)}`,
        commandName,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    const buffer = Buffer.from(await response.arrayBuffer());

    if (!response.ok) {
      const { code, message } = parseReporterError(
        buffer.toString("utf-8"),
      );
      throw mapReporterError({
        code,
        message,
        command: commandName,
        httpStatus: response.status,
        vendorId: this.vendorId,
        accountId: this.opts.accountId,
        date: opts.date,
      });
    }

    // Successful reports are gzipped; errors are not, even under HTTP 200.
    // The gzip magic bytes decide, not the header alone: a proxy can relabel the
    // body, and fetch already unzips one that also carries Content-Encoding.
    const isGzip = buffer[0] === 0x1f && buffer[1] === 0x8b;
    if (isGzip || (contentType.includes("a-gzip") && !buffer.includes(0x09))) {
      try {
        return gunzipSync(buffer).toString("utf-8");
      } catch (err) {
        throw new ReporterError(
          119,
          `Report was not fully downloaded or could not be decompressed: ${
            err instanceof Error ? err.message : String(err)
          }`,
          commandName,
        );
      }
    }

    const text = buffer.toString("utf-8");

    // Reporter frequently returns an error document under HTTP 200, as XML,
    // JSON, or plain text depending on mode. Any of those is a failure, not a
    // report — see `isReporterErrorBody`.
    if (isReporterErrorBody(text)) {
      const { code, message } = parseReporterError(text);
      throw mapReporterError({
        code,
        message,
        command: commandName,
        httpStatus: response.status,
        vendorId: this.vendorId,
        accountId: this.opts.accountId,
        date: opts.date,
      });
    }

    return text;
  }

  /**
   * Fetch one listening report for a single Reporter date.
   *
   * `date` is YYYYMMDD for Daily and Weekly, YYYYMM for Monthly.
   */
  async getReport(args: {
    reportType: string;
    period: Period;
    date: string;
  }): Promise<FetchedReport> {
    const command = `Sales.getReport, ${this.vendorId},${args.reportType},Summary,${args.period},${args.date}`;
    const text = await this.post(command, { date: args.date });
    const { columns, rows } = parseTsv(text);
    // Every report has several tab-separated columns. Anything else is not a
    // report, and parsing it as one would blame Apple for renaming columns.
    if (columns.length === 1) {
      throw new ReporterError(
        0,
        `Reporter answered with a body that is not a tab-separated report and carries no Reporter error code. Possible causes: an HTML maintenance page, a proxy, firewall or captive-portal page, or a Reporter reply this server does not recognise. Retry later, or from a network that reaches reportingitc-reporter.apple.com directly. Body began: ${redactSecrets(text.trim()).slice(0, 200)}`,
        "Sales.getReport",
      );
    }
    return { date: args.date, columns, rows };
  }

  /**
   * Fetch a report for each date in `dates`, tolerating the dates Apple has no
   * data for.
   *
   * Every date is a separate Reporter round trip — that is the protocol, not a
   * design choice — so callers must cap the list before getting here. Requests
   * run serially to stay under Apple's throttle. A rate-limit error aborts the
   * whole range rather than hammering through the remaining dates. A delayed
   * report (code 117) also stops the range, but keeps what was already fetched:
   * dates run oldest first, so the delayed one is normally the newest.
   */
  async getReportRange(args: {
    reportType: string;
    period: Period;
    dates: string[];
  }): Promise<RangeResult> {
    const reports: FetchedReport[] = [];
    const missing: MissingReport[] = [];

    for (const [i, date] of args.dates.entries()) {
      try {
        const report = await this.getReport({
          reportType: args.reportType,
          period: args.period,
          date,
        });
        if (report.columns.length === 0) {
          missing.push({ date, reason: "Apple returned an empty report body" });
          continue;
        }
        reports.push(report);
      } catch (err) {
        if (err instanceof NoDataError) {
          missing.push({ date, code: err.code, reason: err.reason });
          continue;
        }
        if (err instanceof ReportDelayedError && reports.length > 0) {
          missing.push({ date, code: err.code, reason: err.message });
          for (const later of args.dates.slice(i + 1)) {
            missing.push({
              date: later,
              reason: `not requested, because Apple's ${date} report is delayed`,
            });
          }
          break;
        }
        throw err;
      }
    }

    return { reports, missing };
  }

  /**
   * `Sales.getVendors` — the vendor numbers this token can read. Used by the
   * access check: it is the cheapest call that proves the token works and
   * proves the configured vendor number is one of the token's own.
   *
   * A non-empty body with no vendor number in it is not a vendor list. An
   * HTML maintenance page, a proxy block page, or a captive portal can all
   * arrive under HTTP 200 without a Reporter error code, and filtering one of
   * them down to `[]` would let the access check report a working token for a
   * request that never reached Reporter. That case throws.
   *
   * An empty body still returns `[]`. What Reporter sends for a token with no
   * vendor numbers is undocumented and unconfirmed, so this keeps the earlier
   * behaviour rather than guessing; the access check then leaves
   * `configuredVendorIsAuthorized` unset instead of claiming either answer.
   */
  async getVendors(): Promise<string[]> {
    const text = await this.post("Sales.getVendors", { mode: "Normal" });
    const vendors = text
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s));
    if (vendors.length === 0 && text.trim() !== "") {
      throw new ReporterError(
        0,
        `Reporter answered with a body that is not a vendor list and carries no Reporter error code, so the token could not be verified. Possible causes: an HTML maintenance page, a proxy, firewall or captive-portal page, or a Reporter reply this server does not recognise. Retry later, or from a network that reaches reportingitc-reporter.apple.com directly; if it persists, check the token with Reporter's viewToken command. Body began: ${redactSecrets(text.trim()).slice(0, 200)}`,
        "Sales.getVendors",
      );
    }
    return vendors;
  }

  /**
   * `Sales.viewToken` — best effort. When Apple answers, the body carries the
   * token's expiration date, which is the single most useful thing to show a
   * user (tokens die silently at 180 days). Some Reporter deployments require
   * a password for this command and reject a token-only call, so callers must
   * treat a failure here as "unknown", never as a broken setup.
   */
  async viewToken(): Promise<string | undefined> {
    const text = await this.post("Sales.viewToken", { mode: "Normal" });
    const match = /(\d{4}-\d{2}-\d{2})/.exec(text);
    return match?.[1];
  }
}
