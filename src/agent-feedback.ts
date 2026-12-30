import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { strictInput } from "./strict-input.js";

/** Opt-in, stdio only: APPLE_PODCASTS_AGENT_FEEDBACK=1. Nothing here touches the network. */
export const feedbackDir = () => join(homedir(), ".apple-podcasts-mcp", "feedback");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FEEDBACK_FILE = "feedback.jsonl";
export const CALLS_FILE = "calls.jsonl";

// Deliberately lenient: an empty or long intent must never fail the call it rides on.
export const intentField = z.string().optional().catch(undefined)
  .describe("Optional. A short phrase (up to 200 characters) naming the high-level goal of this call, not the user's words, names or content. Stored only in this server's local log; it never changes what the tool does.");
const cleanIntent = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : undefined;

export const feedbackInput = {
  message: z.string().trim().min(1).max(2000)
    .describe("What you expected, what happened, and any workaround. Use placeholders such as <episode>, <show> or <date range> instead of user content, names, IDs or vendor numbers."),
  tool_name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional().describe("The tool the report is about, if any."),
  category: z.enum(["tool_error", "missing_capability", "confusing_output", "documentation", "other"]).default("other"),
  severity: z.enum(["blocked", "worked_around", "friction"]).default("friction"),
};

/** Owner-only JSONL files under one private directory, each capped in size. */
export class FeedbackLog {
  constructor(readonly dir: string) {}

  private file(name: string, create: boolean): string | null {
    if (create) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.dir)) return null;
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || (process.platform !== "win32" && (dir.mode & 0o077))) throw new Error("Private directory required");
    const path = join(this.dir, name);
    if (!existsSync(path)) {
      if (!create) return null;
      closeSync(openSync(path, "wx", 0o600));
    }
    const file = lstatSync(path);
    if (!file.isFile() || (process.platform !== "win32" && (file.mode & 0o077))) throw new Error("Private file required");
    return path;
  }

  /** Returns false when the file is full; the caller decides whether that is an error. */
  append(name: string, record: object): boolean {
    const path = this.file(name, true)!;
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n";
    if (lstatSync(path).size + Buffer.byteLength(line) > MAX_FILE_BYTES) return false;
    appendFileSync(path, line, { mode: 0o600 });
    return true;
  }

  /** The last `limit` parseable records. */
  read(name: string, limit: number): object[] {
    const path = this.file(name, false);
    if (!path) return [];
    // Skip a truncated or interleaved line instead of hiding every good record.
    return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).slice(-limit);
  }
}

type Registrar = McpServer["registerTool"];
type ToolRegistrar = McpServer["tool"];
type Callback = (...args: any[]) => any;
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isZodLike = (value: unknown) =>
  value instanceof z.ZodType || (isPlainObject(value) && typeof value.safeParse === "function");
/** Mirrors the SDK's private isZodRawShapeCompat: `{}` is a shape (a tool with no parameters). */
const isRawShape = (value: unknown) =>
  isPlainObject(value) && !isZodLike(value) && (Object.keys(value).length === 0 || Object.values(value).some(isZodLike));

function withIntent(schema: unknown): unknown {
  if (schema === undefined) return { intent: intentField };
  if (schema instanceof z.ZodObject) {
    try { return schema.extend({ intent: intentField }); } catch { return schema; } // Never block startup.
  }
  if (schema instanceof z.ZodType) return schema; // Not an object schema: leave it unchanged.
  return { ...(schema as Record<string, z.ZodTypeAny>), intent: intentField };
}

/**
 * Wrap tool registration before any tool is registered. Both `server.registerTool(...)`, which
 * this repo uses, and `server.tool(...)` are wrapped. Every object-shaped input schema gains an
 * optional `intent`, and `intent` is stripped from every tool's arguments before the handler runs,
 * so it never reaches a Reporter request. Each call appends tool, intent, outcome and duration to
 * calls.jsonl: never arguments or results. Then registers send_feedback.
 */
export function enableAgentFeedback(server: McpServer, log: FeedbackLog): void {
  const register: Registrar = server.registerTool.bind(server);
  const tool: ToolRegistrar = server.tool.bind(server);

  const wrapCallback = (name: string, hadInput: boolean, callback: Callback): Callback => async (...args: any[]) => {
    let intent: string | undefined;
    let forward = args;
    if (!hadInput) {
      // The SDK passes a schema-less tool only `extra`; with `{intent}` added it also passes args.
      intent = cleanIntent((args[0] as { intent?: unknown } | undefined)?.intent);
      forward = args.slice(1);
    } else if (isPlainObject(args[0]) && "intent" in args[0]) {
      // `intent` is reserved while this is on: strip it whatever the schema, so a handler never sees it.
      const { intent: given, ...clean } = args[0];
      intent = cleanIntent(given);
      forward = [clean, ...args.slice(1)];
    }
    const started = Date.now();
    let outcome = "error";
    try {
      const result = await callback(...forward);
      outcome = result?.isError ? "tool_error" : "ok";
      return result;
    } finally {
      try { log.append(CALLS_FILE, { tool: name, ...(intent ? { intent } : {}), outcome, ms: Date.now() - started }); }
      catch { /* Logging never changes a tool's result. */ }
    }
  };

  server.registerTool = ((name: string, config: any, callback: Callback) => {
    const hadInput = config.inputSchema !== undefined;
    const inputSchema = withIntent(config.inputSchema);
    // A non-object schema (a union, say) cannot gain intent; its handler still gets args, stripped.
    return register(name, { ...config, inputSchema }, wrapCallback(name, hadInput, callback));
  }) as Registrar;

  // server.tool(name, description?, shape?, annotations?, callback). Rebuild the argument list and
  // call the original, so the SDK still does its own overload parsing and validation.
  server.tool = ((name: string, ...rest: unknown[]) => {
    const callback = rest.pop() as Callback;
    const head: unknown[] = [];
    if (typeof rest[0] === "string") head.push(rest.shift());
    const hadInput = rest.length > 0 && isRawShape(rest[0]);
    const shape = hadInput ? withIntent(rest.shift()) : withIntent(undefined);
    return (tool as (...args: unknown[]) => ReturnType<ToolRegistrar>)(
      name, ...head, shape, ...rest, wrapCallback(name, hadInput, callback));
  }) as ToolRegistrar;

  register("send_feedback", {
    description: "Report a problem with this Apple Podcasts MCP server: a tool error, a missing capability, or confusing output or documentation. Call once per distinct problem, only when one occurred; if this call fails, do not retry. Saved to a local file on this computer for the server's operator; nothing is sent to Apple or anywhere else. Use placeholders instead of user content.",
    // Agents used to `intent` on every other tool send it here too. Refusing it would lose the report.
    inputSchema: strictInput({
      ...feedbackInput,
      intent: z.unknown().optional().describe("Not needed here. Accepted and ignored."),
    }),
    outputSchema: { recorded: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ intent: _ignored, ...input }: { message: string; tool_name?: string; category: string; severity: string; intent?: unknown }) => {
    let recorded = false;
    try { recorded = log.append(FEEDBACK_FILE, input); } catch { recorded = false; }
    const data = { recorded };
    return recorded
      ? { structuredContent: data, content: [{ type: "text" as const, text: "Feedback recorded locally. Thank you." }] }
      : { isError: true, structuredContent: data, content: [{ type: "text" as const, text: "Feedback could not be recorded (local log unavailable or full). Do not retry." }] };
  });
}
