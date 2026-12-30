import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";
import { ReporterClient } from "../client.js";
import { createServer } from "../server.js";
import { gzipReport, SHOW_WORLDWIDE_TSV, textResponse, VENDORS_TEXT } from "./fixtures/reports.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const f of cleanups.splice(0).reverse()) await f();
});

const TOOLS: Record<string, { args: Record<string, unknown>; valid: string[] }> = {
  apple_podcasts_check_access: { args: {}, valid: [] },
  apple_podcasts_summary: {
    args: { start: "2026-07-28", end: "2026-07-28" },
    valid: ["period", "start", "end", "max_periods", "worldwide"],
  },
  apple_podcasts_episodes: {
    args: { start: "2026-07-28", end: "2026-07-28" },
    valid: ["period", "start", "end", "max_periods", "limit", "sort_by", "worldwide"],
  },
  apple_podcasts_followers: {
    args: { start: "2026-07-28", end: "2026-07-28" },
    valid: ["period", "start", "end", "max_periods"],
  },
};
const FEEDBACK_TOOL = {
  args: { message: "Expected <episode> plays." },
  valid: ["message", "tool_name", "category", "severity", "intent"],
};

async function connect(feedback: boolean) {
  const root = mkdtempSync(join(tmpdir(), "example-strict-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "feedback");
  const fetchStub = vi.fn(async (_url: string, init: RequestInit) =>
    String(init.body).includes("getReport")
      ? gzipReport(SHOW_WORLDWIDE_TSV)
      : textResponse(VENDORS_TEXT),
  );
  vi.stubGlobal("fetch", fetchStub);
  const server = createServer(
    new ReporterClient("tok", "87654321"),
    feedback
      ? { beforeRegistration: (s) => enableAgentFeedback(s, new FeedbackLog(dir)) }
      : {},
  );
  const client = new Client({ name: "strict-input-test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return {
      isError: Boolean(r.isError),
      text: (r.content as { text: string }[])[0].text,
    };
  };
  return { client, call, fetchStub, dir };
}

describe.each([false, true])("unknown arguments, agent feedback %s", (feedback) => {
  const expected = feedback ? { ...TOOLS, send_feedback: FEEDBACK_TOOL } : TOOLS;
  const validFor = (name: string) =>
    feedback && name !== "send_feedback"
      ? [...expected[name as keyof typeof expected].valid, "intent"]
      : expected[name as keyof typeof expected].valid;

  it("advertises additionalProperties: false on every registered tool", async () => {
    const { client } = await connect(feedback);
    const { tools } = await client.listTools();
    // A new tool has to be added here, so it cannot skip these tests.
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
    for (const t of tools) {
      expect(t.inputSchema.additionalProperties, t.name).toBe(false);
      expect(Object.keys(t.inputSchema.properties ?? {}), t.name).toEqual(validFor(t.name));
    }
  });

  it.each(Object.keys(expected))("%s refuses one, naming it and the valid ones", async (name) => {
    const { call, fetchStub, dir } = await connect(feedback);
    const { args } = expected[name as keyof typeof expected];
    const { isError, text } = await call(name, { ...args, shwo_name: "x" });
    expect(isError).toBe(true);
    expect(text).toContain('Unknown argument "shwo_name"');
    const valid = validFor(name);
    expect(text).toContain(
      valid.length ? `Valid arguments: ${valid.join(", ")}.` : "This tool takes no arguments.",
    );
    expect(fetchStub).not.toHaveBeenCalled();
    expect(existsSync(join(dir, FEEDBACK_FILE))).toBe(false);
  });

  it.each(Object.keys(expected))("%s still accepts its own arguments", async (name) => {
    const { call } = await connect(feedback);
    const { isError, text } = await call(name, expected[name as keyof typeof expected].args);
    expect(isError, text).toBe(false);
  });
});

describe("intent", () => {
  it("does not cost send_feedback its report, whatever its value, and is not recorded", async () => {
    const { call, dir } = await connect(true);
    const values = ["weekly review", "", "x".repeat(5000), 42, null, { a: 1 }, ["b"]];
    for (const intent of values) {
      const { isError, text } = await call("send_feedback", { ...FEEDBACK_TOOL.args, intent });
      expect(isError, text).toBe(false);
    }
    const reports = readFileSync(join(dir, FEEDBACK_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(reports).toHaveLength(values.length);
    for (const report of reports) {
      expect(report.message).toBe(FEEDBACK_TOOL.args.message);
      expect(report).not.toHaveProperty("intent");
    }
  });

  it.each(Object.keys(TOOLS))("never fails %s when feedback is on, whatever its value", async (name) => {
    const { call, dir } = await connect(true);
    const values = ["weekly review", "", "x".repeat(5000), 42, null, { a: 1 }, ["b"]];
    for (const intent of values) {
      const { isError, text } = await call(name, { ...TOOLS[name].args, intent });
      expect(isError, text).toBe(false);
    }
    const log = readFileSync(join(dir, CALLS_FILE), "utf8").trim().split("\n");
    expect(log).toHaveLength(values.length);
    expect(JSON.parse(log[0])).toMatchObject({ tool: name, intent: "weekly review", outcome: "ok" });
  });

  it.each(Object.keys(TOOLS))("is an unknown argument to %s when feedback is off", async (name) => {
    const { call } = await connect(false);
    const { isError, text } = await call(name, { ...TOOLS[name].args, intent: "x" });
    expect(isError).toBe(true);
    expect(text).toContain('Unknown argument "intent"');
  });
});
