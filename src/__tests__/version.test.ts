import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReporterClient } from "../client.js";
import { createServer } from "../server.js";
import { gzipReport, SHOW_WORLDWIDE_TSV } from "./fixtures/reports.js";

// The version is hardcoded in server.ts and client.ts. The 2026-11-17 audit
// found both a release behind package.json; these keep them from drifting.
const pkg = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
) as { version: string };
const serverJson = JSON.parse(
  readFileSync(new URL("../../server.json", import.meta.url), "utf-8"),
) as { version: string; packages: { version: string }[] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("version strings", () => {
  it("serverInfo.version matches package.json", async () => {
    const server = createServer(new ReporterClient("tok", "87654321"));
    const client = new Client({ name: "version-test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const info = client.getServerVersion();
    await client.close();
    expect(info?.name).toBe("apple-podcasts-mcp");
    expect(info?.version).toBe(pkg.version);
  });

  it("the Reporter User-Agent carries the package.json version", async () => {
    const headers: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        headers.push(init.headers as Record<string, string>);
        return gzipReport(SHOW_WORLDWIDE_TSV);
      }),
    );
    await new ReporterClient("tok", "87654321").getReport({
      reportType: "apShowListeningWorldwide",
      period: "Daily",
      date: "20260728",
    });
    expect(headers[0]["User-Agent"]).toBe(`apple-podcasts-mcp/${pkg.version}`);
  });

  it("server.json lists the package.json version for the server and the npm package", () => {
    expect(serverJson.version).toBe(pkg.version);
    expect(serverJson.packages.map((p) => p.version)).toEqual([pkg.version]);
  });
});
