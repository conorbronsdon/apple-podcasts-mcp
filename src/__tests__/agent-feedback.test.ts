import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";
import { ReporterClient } from "../client.js";
import { createServer, READ_ONLY_ANNOTATIONS } from "../server.js";
import { gzipReport, SHOW_WORLDWIDE_TSV, SHOW_WORLDWIDE_TSV_DAY2 } from "./fixtures/reports.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "example-feedback-"));
  dirs.push(d);
  return join(d, "feedback");
}

const DEFAULT_TOOLS = [
  "apple_podcasts_check_access",
  "apple_podcasts_episodes",
  "apple_podcasts_followers",
  "apple_podcasts_summary",
];

async function connected(
  feedbackDirectory?: string,
  extra?: (server: ReturnType<typeof createServer>) => void,
  reporter = new ReporterClient("tok", "87654321"),
) {
  const log = feedbackDirectory ? new FeedbackLog(feedbackDirectory) : undefined;
  const server = createServer(reporter, log ? { beforeRegistration: (s) => enableAgentFeedback(s, log) } : {});
  extra?.(server);
  const client = new Client({ name: "example-feedback-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** Two-day summary fixture; returns the request bodies sent to (stubbed) Apple. */
function stubReporter() {
  const bodies: string[] = [];
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return gzipReport(n++ % 2 === 0 ? SHOW_WORLDWIDE_TSV : SHOW_WORLDWIDE_TSV_DAY2);
  }));
  return bodies;
}
const SUMMARY_ARGS = { start: "2026-07-28", end: "2026-07-29" };

describe("agent feedback is opt-in", () => {
  it("leaves the default catalog without intent or send_feedback", async () => {
    const c = await connected();
    try {
      const { tools } = await c.client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(DEFAULT_TOOLS);
      expect(tools.filter((t) => "intent" in ((t.inputSchema.properties ?? {}) as object))).toEqual([]);
    } finally { await c.close(); }
  });
});

describe("agent feedback when enabled", () => {
  it("adds an optional string intent to every tool, configured or not, and registers send_feedback", async () => {
    for (const reporter of [new ReporterClient("tok", "87654321"), new ReporterClient("", "")]) {
      const c = await connected(tempDir(), undefined, reporter);
      try {
        const { tools } = await c.client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([...DEFAULT_TOOLS, "send_feedback"].sort());
        const feedback = tools.find((t) => t.name === "send_feedback")!;
        expect(feedback.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
        // Declared so a client that validates locally does not drop a report over it, but ignored.
        expect((feedback.inputSchema.properties as any).intent.description).toMatch(/ignored/);
        for (const tool of tools.filter((t) => t.name !== "send_feedback")) {
          expect(tool.inputSchema.properties, tool.name).toHaveProperty("intent");
          expect((tool.inputSchema.properties as any).intent.type, tool.name).toBe("string");
          expect(tool.inputSchema.required ?? [], tool.name).not.toContain("intent");
          // server.tool's annotations argument still lands after intent is inserted.
          expect(tool.annotations, tool.name).toEqual(READ_ONLY_ANNOTATIONS);
        }
      } finally { await c.close(); }
    }
  });

  it("a real tool called with intent behaves exactly as without it, and logs no arguments", async () => {
    const plain = await connected(); // flag off
    let baseline: unknown; let baselineBodies: string[];
    try {
      baselineBodies = stubReporter();
      baseline = await plain.client.callTool({ name: "apple_podcasts_summary", arguments: SUMMARY_ARGS });
    } finally { await plain.close(); }
    vi.unstubAllGlobals();

    const dir = tempDir();
    const c = await connected(dir);
    try {
      const bodies = stubReporter();
      const result = await c.client.callTool({ name: "apple_podcasts_summary", arguments: { ...SUMMARY_ARGS, intent: "weekly show check" } });
      expect(result.isError).not.toBe(true);
      expect(result).toEqual(baseline);
      expect(bodies).toEqual(baselineBodies);
      expect(bodies.join("")).not.toContain("weekly show check");
      const calls = lines(join(dir, CALLS_FILE));
      const call = calls[calls.length - 1];
      expect(call).toMatchObject({ tool: "apple_podcasts_summary", intent: "weekly show check", outcome: "ok" });
      expect(JSON.stringify(call)).not.toContain("2026-07-28");
      expect(Object.keys(call).sort()).toEqual(["intent", "ms", "outcome", "tool", "ts"]);
    } finally { await c.close(); }
  });

  it("never passes intent to a handler, whatever the schema or registration API", async () => {
    const seen: [string, unknown][] = [];
    const ok = { content: [{ type: "text" as const, text: "ok" }] };
    const isExtra = (x: unknown) => typeof x === "object" && x !== null && "signal" in x;
    const c = await connected(tempDir(), (server) => {
      server.registerTool("example_strict", { inputSchema: z.object({ value: z.number() }).strict() },
        async (args: unknown) => { seen.push(["strict", args]); return ok; });
      // Not a ZodObject, and lets unknown keys through: the wrapper cannot extend it but still strips.
      server.registerTool("example_union", { inputSchema: z.union([z.object({ value: z.number() }).passthrough(), z.object({ other: z.string() })]) },
        async (args: unknown) => { seen.push(["union", args]); return ok; });
      server.tool("example_shape", "Raw shape.", { value: z.number() }, READ_ONLY_ANNOTATIONS,
        async (args: unknown, extra: unknown) => { seen.push(["shape", [args, isExtra(extra)]]); return ok; });
      server.tool("example_empty_shape", "Empty raw shape, like apple_podcasts_check_access.", {},
        async (args: unknown, extra: unknown) => { seen.push(["empty", [args, isExtra(extra)]]); return ok; });
      server.tool("example_bare", "No schema.", async (extra: unknown) => { seen.push(["bare", isExtra(extra) ? "extra" : extra]); return ok; });
      server.tool("example_bare_annotated", READ_ONLY_ANNOTATIONS, async (extra: unknown) => {
        seen.push(["bare_annotated", isExtra(extra) ? "extra" : extra]); return ok;
      });
    });
    try {
      for (const [name, args] of [
        ["example_strict", { value: 1 }], ["example_union", { value: 2 }], ["example_shape", { value: 3 }],
        ["example_empty_shape", {}], ["example_bare", {}], ["example_bare_annotated", {}],
      ] as const) {
        const result = await c.client.callTool({ name, arguments: { ...args, intent: "check" } });
        expect(result.isError, name).not.toBe(true);
      }
      expect(seen).toEqual([
        ["strict", { value: 1 }],
        ["union", { value: 2 }],
        ["shape", [{ value: 3 }, true]],
        ["empty", [{}, true]],
        ["bare", "extra"],
        ["bare_annotated", "extra"],
      ]);
      const { tools } = await c.client.listTools();
      expect(tools.find((t) => t.name === "example_bare_annotated")!.annotations).toEqual(READ_ONLY_ANNOTATIONS);
    } finally { await c.close(); }
  });

  it("never fails a call because of its intent, and truncates what it logs", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      stubReporter();
      for (const intent of ["", "   ", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const result = await c.client.callTool({ name: "apple_podcasts_summary", arguments: { ...SUMMARY_ARGS, intent } });
        expect(result.isError, JSON.stringify(intent).slice(0, 20)).not.toBe(true);
      }
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls).toHaveLength(6);
      expect(calls.slice(0, 5).every((call) => !("intent" in call))).toBe(true);
      expect(calls[5].intent).toBe("y".repeat(200));
    } finally { await c.close(); }
  });

  it("logs a tool error as tool_error", async () => {
    const dir = tempDir();
    const c = await connected(dir, undefined, new ReporterClient("", ""));
    try {
      const result = await c.client.callTool({ name: "apple_podcasts_check_access", arguments: {} });
      expect(result.isError).toBe(true);
      expect(lines(join(dir, CALLS_FILE))[0]).toMatchObject({ tool: "apple_podcasts_check_access", outcome: "tool_error" });
    } finally { await c.close(); }
  });

  it("records feedback in an owner-only local file and reads it back", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      const result = await c.client.callTool({ name: "send_feedback", arguments: {
        message: "Expected <episode> plays; got an empty report. Worked around with a Weekly period.",
        tool_name: "apple_podcasts_episodes", category: "confusing_output", severity: "worked_around" } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ recorded: true });
      expect(JSON.stringify(result)).not.toContain(dir);
      const [report] = lines(join(dir, FEEDBACK_FILE));
      expect(report).toMatchObject({ tool_name: "apple_podcasts_episodes", category: "confusing_output", severity: "worked_around" });
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, FEEDBACK_FILE)).mode & 0o777).toBe(0o600);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 50)).toEqual([report]);
    } finally { await c.close(); }
  });

  it("rejects empty or oversized reports before writing", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      for (const message of ["", "   ", "x".repeat(2001)]) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message } });
        expect(result.isError).toBe(true);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 10)).toEqual([]);
    } finally { await c.close(); }
  });

  it("skips a corrupt line, and the read limit counts only good records", () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(FEEDBACK_FILE, { message: "first" });
    appendFileSync(join(dir, FEEDBACK_FILE), "{\"truncated\n");
    log.append(FEEDBACK_FILE, { message: "second" });
    expect(log.read(FEEDBACK_FILE, 10).map((r: any) => r.message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 2).map((r: any) => r.message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 1).map((r: any) => r.message)).toEqual(["second"]);
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked log directory", async () => {
    const { symlinkSync, mkdirSync } = await import("node:fs");
    const base = mkdtempSync(join(tmpdir(), "example-feedback-")); dirs.push(base);
    mkdirSync(join(base, "real"), { mode: 0o700 });
    symlinkSync(join(base, "real"), join(base, "feedback"));
    const log = new FeedbackLog(join(base, "feedback"));
    expect(() => log.append(FEEDBACK_FILE, { message: "x" })).toThrow(/Private directory/);
  });
});
